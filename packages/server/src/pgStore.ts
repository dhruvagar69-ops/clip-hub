import type { Item, ListQuery, Mode, Platform } from '@cliphub/protocol';
import type pg from 'pg';
import type { Device, DeviceStore, ItemStore, NewItem } from './ports.js';

const ITEM_COLS = 'id, seq, content, type, size, source_device_id, source_device_name, created_at, last_used_at, pinned';
const DEVICE_COLS = 'id, name, platform, mode, created_at, last_seen';

type Row = Record<string, any>;

const toItem = (r: Row): Item => ({
  id: r.id,
  seq: Number(r.seq), // bigint arrives as a string
  content: r.content,
  type: r.type,
  size: r.size,
  sourceDeviceId: r.source_device_id,
  sourceDeviceName: r.source_device_name,
  createdAt: r.created_at.toISOString(),
  lastUsedAt: r.last_used_at.toISOString(),
  pinned: r.pinned,
});

const toDevice = (r: Row): Device => ({
  id: r.id,
  name: r.name,
  platform: r.platform,
  mode: r.mode,
  createdAt: r.created_at.toISOString(),
  lastSeen: r.last_seen.toISOString(),
});

/** Escapes % _ \ so the user's search text is matched literally by ILIKE. */
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

export class PgItemStore implements ItemStore {
  constructor(private pool: pg.Pool) {}

  async upsert(i: NewItem) {
    const age = i.ageMs ?? 0;
    const copiedAt = 'now() - make_interval(secs => $7::double precision / 1000)';
    // Was something else copied after this one? Only possible for a copy that waited in an outbox.
    const late =
      age > 0 &&
      (await this.pool.query(`select 1 from items where hash <> $1 and last_used_at > now() - make_interval(secs => $2::double precision / 1000) limit 1`, [i.hash, age])).rowCount! > 0;
    // One statement does insert, re-copy and duplicate detection. The latest item is the one with the newest
    // last_used_at. Known text moves to the top unless it is already there (which stops echo loops) or is late.
    const r = await this.pool.query(
      `insert into items (hash, content, type, size, source_device_id, source_device_name, created_at, last_used_at)
       values ($1, $2, $3, $4, $5, $6, ${copiedAt}, ${copiedAt})
       on conflict (hash) do update
         set last_used_at = excluded.last_used_at, seq = nextval('item_seq'),
             source_device_id = excluded.source_device_id, source_device_name = excluded.source_device_name
         where not $8::boolean and items.id <> (select id from items order by last_used_at desc, seq desc limit 1)
       returning ${ITEM_COLS}, (xmax = 0) as inserted`,
      [i.hash, i.content, i.type, i.size, i.deviceId, i.deviceName, age, late],
    );
    const row = r.rows[0] ?? (await this.pool.query(`select ${ITEM_COLS} from items where hash = $1`, [i.hash])).rows[0]!;
    const status = late ? ('filed' as const) : !r.rows[0] ? ('duplicate' as const) : r.rows[0].inserted ? ('created' as const) : ('bumped' as const);
    return { item: toItem(row), status };
  }

  async bump(id: string) {
    const r = await this.pool.query(
      `update items set last_used_at = now(), seq = nextval('item_seq') where id = $1 returning ${ITEM_COLS}`,
      [id],
    );
    return r.rows[0] ? toItem(r.rows[0]) : null;
  }

  async list(q: Pick<ListQuery, 'limit' | 'offset' | 'q' | 'pinned' | 'sinceSeq'>) {
    if (q.sinceSeq !== undefined) {
      const r = await this.pool.query(`select ${ITEM_COLS} from items where seq > $1 order by seq asc limit $2`, [q.sinceSeq, q.limit]);
      return r.rows.map(toItem);
    }
    const r = await this.pool.query(
      `select ${ITEM_COLS} from items
       where ($1::text is null or content ilike $1)
         and ($2::boolean is null or pinned = $2)
       order by last_used_at desc, seq desc limit $3 offset $4`,
      [q.q ? likePattern(q.q) : null, q.pinned ?? null, q.limit, q.offset],
    );
    return r.rows.map(toItem);
  }

  async setPinned(id: string, pinned: boolean) {
    const r = await this.pool.query(`update items set pinned = $2 where id = $1 returning ${ITEM_COLS}`, [id, pinned]);
    return r.rows[0] ? toItem(r.rows[0]) : null;
  }

  async remove(id: string) {
    return ((await this.pool.query('delete from items where id = $1', [id])).rowCount ?? 0) > 0;
  }

  async removeMany(ids: string[]) {
    return (await this.pool.query('delete from items where id = any($1::uuid[])', [ids])).rowCount ?? 0;
  }

  async clear(includePinned: boolean) {
    const r = await this.pool.query('delete from items where $1::boolean or not pinned', [includePinned]);
    return r.rowCount ?? 0;
  }

  async prune(maxItems: number, retentionDays: number) {
    const r = await this.pool.query<{ id: string }>(
      `delete from items
       where not pinned
         and (last_used_at < now() - make_interval(days => $2)
              or id in (select id from items where not pinned order by seq desc offset $1))
       returning id`,
      [maxItems, retentionDays],
    );
    return r.rows.map((x) => x.id);
  }

  async latestSeq() {
    const r = await this.pool.query('select coalesce(max(seq), 0) as seq from items');
    return Number(r.rows[0]!.seq);
  }
}

export class PgDeviceStore implements DeviceStore {
  constructor(private pool: pg.Pool) {}

  async insert(d: { name: string; platform: Platform; tokenHash: string }) {
    const r = await this.pool.query(
      `insert into devices (name, platform, token_hash) values ($1, $2, $3) returning ${DEVICE_COLS}`,
      [d.name, d.platform, d.tokenHash],
    );
    return toDevice(r.rows[0]!);
  }

  async findByTokenHash(hash: string) {
    const r = await this.pool.query(`select ${DEVICE_COLS} from devices where token_hash = $1 and revoked_at is null`, [hash]);
    return r.rows[0] ? toDevice(r.rows[0]) : null;
  }

  async touch(id: string) {
    await this.pool.query('update devices set last_seen = now() where id = $1', [id]);
  }

  async setMode(id: string, mode: Mode) {
    const r = await this.pool.query(`update devices set mode = $2 where id = $1 and revoked_at is null returning ${DEVICE_COLS}`, [id, mode]);
    return r.rows[0] ? toDevice(r.rows[0]) : null;
  }

  async revoke(id: string) {
    return ((await this.pool.query('update devices set revoked_at = now() where id = $1 and revoked_at is null', [id])).rowCount ?? 0) > 0;
  }

  async list() {
    const r = await this.pool.query(`select ${DEVICE_COLS} from devices where revoked_at is null order by created_at`);
    return r.rows.map(toDevice);
  }
}
