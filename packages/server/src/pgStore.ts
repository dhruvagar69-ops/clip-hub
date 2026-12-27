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
    // One statement does insert, re-copy and duplicate detection:
    //  - new text: inserted
    //  - known text: moved to the top (new seq, new last_used_at), unless it already is the newest item,
    //    in which case the WHERE blocks the update. That is what stops two devices echoing one clip back and forth.
    const r = await this.pool.query(
      `insert into items (hash, content, type, size, source_device_id, source_device_name)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (hash) do update
         set last_used_at = now(), seq = nextval('item_seq'),
             source_device_id = excluded.source_device_id, source_device_name = excluded.source_device_name
         where items.seq < (select max(seq) from items)
       returning ${ITEM_COLS}, (xmax = 0) as inserted`,
      [i.hash, i.content, i.type, i.size, i.deviceId, i.deviceName],
    );
    if (r.rows[0]) return { item: toItem(r.rows[0]), status: r.rows[0].inserted ? ('created' as const) : ('bumped' as const) };
    const existing = await this.pool.query(`select ${ITEM_COLS} from items where hash = $1`, [i.hash]);
    return { item: toItem(existing.rows[0]!), status: 'duplicate' as const };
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
       order by seq desc limit $3 offset $4`,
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
