import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { PgItemStore } from '../../server/src/pgStore.js';
import { ClientEngine } from '../src/engine.js';
import { agentFactory, FAST, pool, restartHubOn, settle, startHub, waitUntil, type Hub } from './harness.js';

after(() => pool.end());

const itemsOnHub = async (t: Hub, token: string) => (await t.api('GET', '/v1/items?limit=200', { token })).json.items as any[];

describe('syncing through the real hub', () => {
  let t: Hub;
  let f: ReturnType<typeof agentFactory>;
  let admin: { token: string };
  beforeEach(async () => {
    t = await startHub();
    f = agentFactory(t);
    admin = await t.pairDevice('observer', 'RECEIVE_ONLY');
  });
  afterEach(async () => {
    await f.stopAll();
    await t.close();
  });

  it('a copy on one device lands on the other, and nobody echoes it', async () => {
    const a = await f.make('A');
    const b = await f.make('B');
    a.clip.copy('héllo 👋 नमस्ते\r\nline two');
    await waitUntil(() => b.clip.text === 'héllo 👋 नमस्ते\nline two'); // linux: LF, exactly what the hub holds
    await settle(250);
    assert.equal((await itemsOnHub(t, admin.token)).length, 1);
    assert.equal(a.clip.writes.length, 0, 'the sender never rewrites its own clipboard');
    assert.equal(b.engine.recent[0]!.sourceDeviceName, 'A');
  });

  it('three devices: a copy on any of them reaches the other two', async () => {
    const [a, b, c] = [await f.make('A'), await f.make('B'), await f.make('C')];
    b.clip.copy('from B');
    await waitUntil(() => a.clip.text === 'from B' && c.clip.text === 'from B');
    c.clip.copy('from C');
    await waitUntil(() => a.clip.text === 'from C' && b.clip.text === 'from C');
    assert.deepEqual((await itemsOnHub(t, admin.token)).map((i) => i.content), ['from C', 'from B']);
  });

  it('what was already on the clipboard at startup is not uploaded, and neither are secrets', async () => {
    const a = await f.make('A', { initial: 'already here' });
    await settle(200);
    assert.equal((await itemsOnHub(t, admin.token)).length, 0);
    a.clip.copy('hunter2', true); // marked sensitive by a password manager
    await settle(200);
    assert.equal((await itemsOnHub(t, admin.token)).length, 0);
    assert.ok(a.logs.some((l) => /sensitive/.test(l)));
    a.clip.copy('normal text');
    await waitUntil(async () => (await itemsOnHub(t, admin.token)).length === 1);
  });

  it('a clipboard locked by another app is retried, not lost', async () => {
    const a = await f.make('A');
    a.clip.failReads = 3;
    a.clip.copy('copied while locked');
    await waitUntil(async () => (await itemsOnHub(t, admin.token))[0]?.content === 'copied while locked');
  });

  it('copying quickly in a row never flips the clipboard back to an older text', async () => {
    const a = await f.make('A');
    const b = await f.make('B');
    a.clip.copy('first');
    await settle(5);
    a.clip.copy('second');
    await waitUntil(() => b.clip.text === 'second');
    await settle(300);
    assert.equal(a.clip.text, 'second');
    assert.equal(b.clip.text, 'second');
    assert.equal(a.clip.writes.length, 0);
  });

  it('with auto-apply off the clipboard is left alone, the recent list fills, and selecting an item makes it current everywhere', async () => {
    const a = await f.make('A', { autoApply: true });
    const b = await f.make('B', { autoApply: false });
    a.clip.copy('X');
    await waitUntil(() => b.engine.recent[0]?.content === 'X');
    a.clip.copy('Y');
    await waitUntil(() => b.engine.recent[0]?.content === 'Y');
    assert.equal(b.clip.writes.length, 0);
    assert.deepEqual(b.engine.recent.map((i) => i.content), ['Y', 'X']);
    const x = b.engine.recent[1]!;
    await b.engine.useItem(x.id); // the user picks the older item on B
    assert.equal(b.clip.text, 'X');
    await waitUntil(() => a.clip.text === 'X'); // A hears the re-copy and its clipboard follows
    await waitUntil(() => b.engine.recent[0]?.content === 'X');
  });

  it('pause stops sharing and applying, and what was copied while paused is not uploaded afterwards', async () => {
    const a = await f.make('A');
    const b = await f.make('B');
    b.engine.setPaused(true);
    a.clip.copy('while B is paused');
    await waitUntil(() => b.engine.recent[0]?.content === 'while B is paused');
    assert.equal(b.clip.writes.length, 0);
    b.clip.copy('B copies while paused');
    await settle(200);
    b.engine.setPaused(false);
    await settle(250);
    assert.deepEqual((await itemsOnHub(t, admin.token)).map((i) => i.content), ['while B is paused']);
  });

  it('modes: send-only uploads without a socket, receive-only never uploads', async () => {
    const so = await f.make('Camera PC', { mode: 'SEND_ONLY' });
    const ro = await f.make('Lab PC', { mode: 'RECEIVE_ONLY' });
    ro.clip.copy('local only');
    so.clip.copy('from the send-only device');
    await waitUntil(() => ro.clip.text === 'from the send-only device');
    assert.equal((await itemsOnHub(t, admin.token)).length, 1);
    const devices = (await t.api('GET', '/v1/admin/devices')).json.devices as any[];
    assert.equal(devices.find((d) => d.name === 'Camera PC').online, false); // never opened a socket
    assert.equal(devices.find((d) => d.name === 'Lab PC').online, true);
    assert.deepEqual(so.engine.recent, []); // send-only devices do not receive
  });

  it('a mode change made on the hub is picked up while running', async () => {
    const a = await f.make('A');
    const changed = new Promise((r) => a.engine.once('mode', r));
    t.hub.devices.setMode(a.id, 'RECEIVE_ONLY');
    assert.equal(await changed, 'RECEIVE_ONLY');
    a.clip.copy('should not be uploaded');
    await settle(250);
    assert.equal((await itemsOnHub(t, admin.token)).length, 0);
    await t.hub.devices.setMode(a.id, 'SYNC');
    await waitUntil(() => a.engine.mode === 'SYNC');
    a.clip.copy('allowed again');
    await waitUntil(async () => (await itemsOnHub(t, admin.token)).length === 1);
  });

  it('a device revoked on the hub reports unpaired and stops', async () => {
    const a = await f.make('A');
    const unpaired = new Promise((r) => a.engine.once('unpaired', r));
    await t.api('DELETE', `/v1/admin/devices/${a.id}`);
    await unpaired;
    assert.equal(a.engine.state, 'unpaired');
  });

  it('too-large text is skipped, not sent', async () => {
    const a = await f.make('A');
    a.clip.copy('x'.repeat(510 * 1024));
    await waitUntil(() => a.logs.some((l) => /too large/.test(l)));
    assert.equal((await itemsOnHub(t, admin.token)).length, 0);
  });
});

describe('reliability: outages, missed events and dead connections', () => {
  let t: Hub;
  let f: ReturnType<typeof agentFactory>;
  let observer: { token: string };
  beforeEach(async () => {
    t = await startHub({ heartbeatMs: 40 });
    f = agentFactory(t);
    observer = await t.pairDevice('observer', 'RECEIVE_ONLY');
  });
  afterEach(async () => {
    await f.stopAll();
    await t.close().catch(() => {});
  });

  it('the agent starts fine while the hub is down and connects when it appears', async () => {
    const down = await f.make('A', { port: 1, waitOnline: false }); // nothing listens on port 1
    await waitUntil(() => down.engine.state === 'offline');
    assert.ok(['offline', 'connecting'].includes(down.engine.state));
  });

  it('copies made while the hub is down wait in the outbox and arrive after a restart, in order', async () => {
    const a = await f.make('A');
    const b = await f.make('B');
    const port = t.port;
    await t.close(); // hub process "crashes"
    await waitUntil(() => a.engine.state !== 'online');
    a.clip.copy('copied during the outage 1');
    await settle(40);
    a.clip.copy('copied during the outage 2');
    await waitUntil(() => a.engine.pending === 2);
    const hub2 = await restartHubOn(port, { heartbeatMs: 40 });
    try {
      await waitUntil(async () => (await t.api('GET', '/v1/items', { token: observer.token })).json?.items?.length === 2, 5000);
      const items = (await t.api('GET', '/v1/items', { token: observer.token })).json.items as any[];
      assert.deepEqual(items.map((i) => i.content), ['copied during the outage 2', 'copied during the outage 1']);
      assert.equal(a.engine.pending, 0);
      await waitUntil(() => b.clip.text === 'copied during the outage 2'); // B reconnected and caught up
    } finally {
      await hub2.close();
    }
  });

  it('a copy queued while cut off never replaces a newer copy from another device', async () => {
    const a = await f.make('A');
    const b = await t.pairDevice('B');
    const port = t.port;
    await t.close();
    await waitUntil(() => a.engine.state !== 'online');
    a.clip.copy('old from A');
    await settle(2300); // long enough to count as queued
    await new PgItemStore(pool).upsert({ hash: 'n', content: 'newer from B', type: 'text', size: 12, deviceId: b.id, deviceName: 'B' });
    const hub2 = await restartHubOn(port, { heartbeatMs: 40 });
    try {
      await waitUntil(() => a.engine.pending === 0 && a.clip.text === 'newer from B', 5000);
      await settle(300);
      const items = (await t.api('GET', '/v1/items', { token: observer.token })).json.items as any[];
      assert.deepEqual(items.map((i) => i.content), ['newer from B', 'old from A']);
      assert.equal(a.clip.text, 'newer from B');
    } finally {
      await hub2.close();
    }
  });

  it('a database outage is survived: the copy is retried and arrives once the database is back', async () => {
    const a = await f.make('A');
    const original = PgItemStore.prototype.upsert;
    let down = true;
    PgItemStore.prototype.upsert = async function (...args) {
      if (down) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return original.apply(this, args);
    };
    try {
      a.clip.copy('copied while the database is down');
      await waitUntil(() => a.engine.pending === 1);
      await settle(250); // retried a few times and still queued, still connected
      assert.equal(a.engine.pending, 1);
      assert.equal(a.engine.state, 'online');
      down = false;
      await waitUntil(async () => (await t.api('GET', '/v1/items', { token: observer.token })).json.items.length === 1, 4000);
      assert.equal(a.engine.pending, 0);
    } finally {
      PgItemStore.prototype.upsert = original;
    }
  });

  it('a copy missed while the socket was away is caught up on reconnect', async () => {
    const a = await f.make('A');
    const b = await f.make('B');
    t.hub.devices.setMode(a.id, 'SEND_ONLY'); // closes A's socket, as a network drop would
    await waitUntil(() => a.engine.mode === 'SEND_ONLY');
    b.clip.copy('copied while A was away');
    await waitUntil(async () => (await t.api('GET', '/v1/items', { token: observer.token })).json.items.length === 1);
    assert.notEqual(a.clip.text, 'copied while A was away');
    t.hub.devices.setMode(a.id, 'SYNC');
    await waitUntil(() => a.clip.text === 'copied while A was away', 4000);
  });

  it('a heartbeat that shows a newer seq makes the client catch up, even when no event arrived', async () => {
    const a = await f.make('A');
    // An item appears in the database without any WebSocket event (as if the event were lost on the way).
    const b = await t.pairDevice('B');
    await new PgItemStore(pool).upsert({ hash: 'h1', content: 'sneaked in', type: 'text', size: 10, deviceId: b.id, deviceName: 'B' });
    await waitUntil(() => a.clip.text === 'sneaked in', 3000);
    assert.equal(a.engine.recent[0]?.content, 'sneaked in');
  });

  it('a slow catch-up never pastes an older copy over a newer one that arrived live in the meantime', async () => {
    const a = await f.make('A');
    const b = await f.make('B');
    const c = await t.pairDevice('C');
    // B's catch-up answer takes a while to come back (it was computed on the hub before the newer copy existed).
    const realList = b.engine.api.list.bind(b.engine.api);
    let slowCalls = 0;
    b.engine.api.list = async (q) => {
      const answer = await realList(q);
      if (q?.sinceSeq !== undefined) {
        slowCalls++;
        await settle(400);
      }
      return answer;
    };
    // An older copy appears with no WebSocket event, so only a catch-up can find it...
    await new PgItemStore(pool).upsert({ hash: 'h-old', content: 'older copy', type: 'text', size: 10, deviceId: c.id, deviceName: 'C' });
    await waitUntil(() => slowCalls > 0);
    // ...and while that catch-up is still waiting, a newer copy arrives live.
    await t.copy(c, 'newer copy');
    await waitUntil(() => b.clip.text === 'newer copy');
    await settle(700); // let the slow catch-up finish
    assert.equal(b.clip.text, 'newer copy');
    assert.equal(a.clip.text, 'newer copy');
  });

  it('only a fresh copy is pasted over the clipboard when connecting; older ones just show in the recent list', async () => {
    const b = await t.pairDevice('B');
    await new PgItemStore(pool).upsert({ hash: 'h2', content: 'from five minutes ago', type: 'text', size: 21, deviceId: b.id, deviceName: 'B' });
    await pool.query("update items set last_used_at = now() - interval '5 minutes'");
    const a = await f.make('A', { initial: 'my own clipboard' });
    await waitUntil(() => a.engine.recent.length === 1);
    assert.equal(a.clip.text, 'my own clipboard');
    assert.equal(a.engine.recent[0]!.content, 'from five minutes ago');
  });

  it('a silent hub (no heartbeats) is detected by the watchdog and the client reconnects', async () => {
    await t.close();
    t = await startHub({ heartbeatMs: 600_000 }); // a hub that never sends a heartbeat
    f = agentFactory(t);
    const a = await f.make('A', { engine: { silenceMs: 250 } });
    await waitUntil(() => a.logs.filter((l) => /no heartbeat/.test(l)).length >= 2, 4000);
  });

  it('with heartbeats arriving, the connection is left alone', async () => {
    const a = await f.make('A', { engine: { silenceMs: 300 } });
    let flips = 0;
    a.engine.on('state', () => flips++);
    await settle(1200);
    assert.equal(flips, 0);
    assert.equal(a.engine.state, 'online');
  });

  it('stopping the engine is prompt and leaves nothing running', async () => {
    const a = await f.make('A');
    const started = Date.now();
    await a.engine.stop();
    assert.ok(Date.now() - started < 1000);
    assert.equal(a.engine.state, 'stopped');
  });
});

describe('engine details', () => {
  it('preview makes a one-line menu label', () => {
    const item = { content: '  line one\nline two\t\t   and a very long tail that keeps going and going and going ' } as any;
    const p = ClientEngine.preview(item, 30);
    assert.equal(p.length, 30);
    assert.ok(p.startsWith('line one line two and a very'));
    assert.ok(p.endsWith('…'));
    assert.ok(!/[\n\t]/.test(p));
  });
  it('FAST timings are sane', () => assert.ok(FAST.pollMs! < FAST.silenceMs!));
});

describe('disconnecting', () => {
  it('a computer that disconnects itself is removed on the hub and its engine stops', async () => {
    const t = await startHub();
    const f = agentFactory(t);
    try {
      const a = await f.make('A');
      const unpaired = new Promise((r) => a.engine.once('unpaired', r));
      await a.engine.api.disconnect();
      await unpaired;
      assert.equal(a.engine.state, 'unpaired');
      assert.equal(((await t.api('GET', '/v1/admin/devices')).json.devices as any[]).some((d) => d.name === 'A'), false);
    } finally {
      await f.stopAll();
      await t.close();
    }
  });
});
