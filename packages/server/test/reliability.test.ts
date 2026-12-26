import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { ListQuery } from '@cliphub/protocol';
import { migrate } from '../src/db.js';
import { isDbUnavailable } from '../src/hub.js';
import { PgItemStore } from '../src/pgStore.js';
import { openWs, pool, startHub, waitUntil } from './helpers.js';

after(() => pool.end());

const connRefused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });

/** An item store whose database can be switched off, to behave like PostgreSQL being restarted. */
class FlakyItems extends PgItemStore {
  down = false;
  override async list(q: Pick<ListQuery, 'limit' | 'offset' | 'q' | 'pinned' | 'sinceSeq'>) {
    if (this.down) throw connRefused();
    return super.list(q);
  }
  override async latestSeq() {
    if (this.down) throw connRefused();
    return super.latestSeq();
  }
}

describe('reliability', () => {
  it('heartbeats arrive regularly and carry the newest seq', async () => {
    const t = await startHub({ heartbeatMs: 40 });
    try {
      const d = await t.pairDevice('Laptop');
      const s = openWs(t.port, d.token);
      await s.opened;
      assert.equal((await s.waitFor((e) => e.type === 'heartbeat')).seq, 0);
      const seq = (await t.copy(d, 'hello')).json.item.seq;
      await s.waitFor((e) => e.type === 'heartbeat' && e.seq === seq);
      s.ws.close();
    } finally {
      await t.close();
    }
  });

  it('a device opening too many sockets closes its oldest, and other devices are not affected', async () => {
    const t = await startHub({ maxSocketsPerDevice: 2 });
    try {
      const a = await t.pairDevice('A');
      const b = await t.pairDevice('B');
      const sockets = [] as ReturnType<typeof openWs>[];
      const codes: number[] = [];
      for (let i = 0; i < 3; i++) {
        const s = openWs(t.port, a.token);
        s.ws.addEventListener('close', (e) => codes.push((e as CloseEvent).code));
        await s.opened;
        sockets.push(s);
      }
      const other = openWs(t.port, b.token);
      await other.opened;
      await waitUntil(() => codes.length === 1);
      assert.deepEqual(codes, [4000]); // the first socket, replaced by a newer connection
      assert.equal(sockets[1]!.ws.readyState, WebSocket.OPEN);
      assert.equal(sockets[2]!.ws.readyState, WebSocket.OPEN);
      assert.equal(other.ws.readyState, WebSocket.OPEN);
      [...sockets, other].forEach((s) => s.ws.close());
    } finally {
      await t.close();
    }
  });

  it('a database outage gives 503 (not a crash), keeps sockets and the process alive, and recovers by itself', async () => {
    const items = new FlakyItems(pool);
    const t = await startHub({ items, heartbeatMs: 40 });
    try {
      const d = await t.pairDevice('Laptop');
      await t.copy(d, 'before');
      const s = openWs(t.port, d.token);
      await s.opened;

      items.down = true;
      const down = await t.api('GET', '/v1/items', { token: d.token });
      assert.equal(down.status, 503);
      assert.equal(down.json.error.code, 'db_unavailable');
      assert.equal((await t.api('GET', '/health')).status, 200); // process alive
      assert.equal((await t.api('GET', '/health/ready')).status, 503); // but not ready
      const before = s.events.filter((e) => e.type === 'heartbeat').length;
      await waitUntil(() => s.events.filter((e) => e.type === 'heartbeat').length > before + 1); // socket still served
      assert.equal(s.ws.readyState, WebSocket.OPEN);

      items.down = false;
      assert.equal((await t.api('GET', '/health/ready')).status, 200);
      assert.equal((await t.api('GET', '/v1/items', { token: d.token })).json.items[0].content, 'before'); // nothing was lost
      s.ws.close();
    } finally {
      await t.close();
    }
  });

  it('tells connection problems from bugs', () => {
    assert.equal(isDbUnavailable(connRefused()), true);
    assert.equal(isDbUnavailable(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' })), true);
    assert.equal(isDbUnavailable(Object.assign(new Error('x'), { code: '08006' })), true);
    assert.equal(isDbUnavailable(new Error('Connection terminated unexpectedly')), true);
    assert.equal(isDbUnavailable(new Error('timeout exceeded when trying to connect')), true);
    assert.equal(isDbUnavailable(Object.assign(new Error('duplicate key'), { code: '23505' })), false);
    assert.equal(isDbUnavailable(new TypeError('x is undefined')), false);
  });

  it('two hubs starting at once cannot race on migrations', async () => {
    await pool.query('drop table if exists items, devices, meta, schema_migrations cascade; drop sequence if exists item_seq');
    const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    assert.equal(results.flat().length, 1, 'the schema is created exactly once');
    assert.equal((await pool.query('select count(*)::int as n from schema_migrations')).rows[0].n, 1);
  });

  it('stopping the hub closes sockets with a normal "going away" so clients reconnect cleanly', async () => {
    const t = await startHub();
    const d = await t.pairDevice('Laptop');
    const s = openWs(t.port, d.token);
    await s.opened;
    const code = new Promise<number>((res) => s.ws.addEventListener('close', (e) => res((e as CloseEvent).code)));
    await t.close();
    assert.equal(await code, 1001);
  });
});
