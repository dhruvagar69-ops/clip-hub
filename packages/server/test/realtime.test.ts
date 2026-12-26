import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { openWs, pool, startHub, waitUntil } from './helpers.js';

after(() => pool.end());

describe('modes, WebSocket and devices', () => {
  let t: Awaited<ReturnType<typeof startHub>>;
  beforeEach(async () => (t = await startHub()));
  afterEach(() => t.close());

  it('RECEIVE_ONLY can read but not copy; SEND_ONLY can copy but not read; DISABLED neither', async () => {
    const ro = await t.pairDevice('Lab PC', 'RECEIVE_ONLY');
    const so = await t.pairDevice('Camera', 'SEND_ONLY');
    const off = await t.pairDevice('Off', 'DISABLED');
    assert.equal((await t.copy(so, 'from camera')).status, 200);
    assert.equal((await t.api('GET', '/v1/items', { token: ro.token })).status, 200);
    assert.equal((await t.copy(ro, 'nope')).json.error.code, 'mode_forbids_send');
    assert.equal((await t.api('GET', '/v1/items', { token: so.token })).json.error.code, 'mode_forbids_receive');
    assert.equal((await t.copy(off, 'x')).status, 403);
    assert.equal((await t.api('GET', '/v1/items', { token: off.token })).status, 403);
    assert.equal((await t.api('GET', '/v1/me', { token: off.token })).status, 200); // a device can always see its own mode
  });

  it('a mode change on the hub applies at once, without pairing again', async () => {
    const d = await t.pairDevice('Laptop 2');
    assert.equal((await t.copy(d, 'a')).status, 200);
    await t.api('PATCH', `/v1/admin/devices/${d.id}`, { body: { mode: 'RECEIVE_ONLY' } });
    assert.equal((await t.copy(d, 'b')).status, 403);
    assert.equal((await t.api('GET', '/v1/me', { token: d.token })).json.mode, 'RECEIVE_ONLY');
  });

  it('every connected device hears a new copy, including the sender; late joiners get hello', async () => {
    const laptop = await t.pairDevice('Laptop 1');
    const phone = await t.pairDevice('Phone 1', 'SYNC', 'android');
    const tablet = await t.pairDevice('Tablet', 'SYNC', 'android');
    const [a, b, c] = [laptop, phone, tablet].map((d) => openWs(t.port, d.token));
    assert.deepEqual(await Promise.all([a.opened, b.opened, c.opened]), [true, true, true]);
    assert.equal((await a.waitFor((e) => e.type === 'hello')).hubId, 'test-hub');
    await t.copy(laptop, 'broadcast me');
    for (const s of [a, b, c]) {
      const ev = await s.waitFor((e) => e.type === 'item');
      assert.equal(ev.item.content, 'broadcast me');
      assert.equal(ev.status, 'created');
    }
    await t.copy(phone, 'broadcast me'); // duplicate of the latest: nobody is told
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.events.filter((e) => e.type === 'item').length, 1);
    [a, b, c].forEach((s) => s.ws.close());
  });

  it('re-copy, pin, delete and clear are broadcast too', async () => {
    const d = await t.pairDevice('Laptop 1');
    const s = openWs(t.port, d.token);
    await s.opened;
    const x = (await t.copy(d, 'X')).json.item;
    await t.copy(d, 'Y');
    await t.api('POST', `/v1/items/${x.id}/use`, { token: d.token });
    assert.equal((await s.waitFor((e) => e.type === 'item' && e.status === 'bumped')).item.content, 'X');
    await t.api('PATCH', `/v1/items/${x.id}`, { token: d.token, body: { pinned: true } });
    assert.equal((await s.waitFor((e) => e.type === 'item.updated')).item.pinned, true);
    await t.api('DELETE', `/v1/items/${x.id}`, { token: d.token });
    assert.equal((await s.waitFor((e) => e.type === 'item.deleted')).id, x.id);
    await t.api('DELETE', '/v1/items', { token: d.token });
    await s.waitFor((e) => e.type === 'resync');
    s.ws.close();
  });

  it('sockets are refused without a good token or without receive rights', async () => {
    const so = await t.pairDevice('Send only', 'SEND_ONLY');
    const gone = await t.pairDevice('Revoked');
    await t.api('DELETE', `/v1/admin/devices/${gone.id}`);
    for (const token of ['', 'bad-token', so.token, gone.token]) assert.equal(await openWs(t.port, token).opened, false, token);
  });

  it('a mode change or revoke closes the open socket at once', async () => {
    const d1 = await t.pairDevice('Laptop 2');
    const d2 = await t.pairDevice('Phone 2', 'SYNC', 'android');
    const s1 = openWs(t.port, d1.token);
    const s2 = openWs(t.port, d2.token);
    await Promise.all([s1.opened, s2.opened]);
    await t.api('PATCH', `/v1/admin/devices/${d1.id}`, { body: { mode: 'SEND_ONLY' } });
    await s1.closed;
    await t.api('DELETE', `/v1/admin/devices/${d2.id}`);
    await s2.closed;
    assert.equal((await t.api('GET', '/v1/me', { token: d2.token })).status, 401);
    assert.equal((await t.copy(d1, 'still allowed to send')).status, 200);
  });

  it('the admin device list shows who is online', async () => {
    const a = await t.pairDevice('A');
    await t.pairDevice('B');
    const s = openWs(t.port, a.token);
    await s.opened;
    const online = await waitUntil(async () => {
      const devices = (await t.api('GET', '/v1/admin/devices')).json.devices as any[];
      return devices.find((d) => d.name === 'A')?.online ? devices : false;
    });
    assert.equal(online.find((d: any) => d.name === 'B').online, false);
    s.ws.close();
  });
});
