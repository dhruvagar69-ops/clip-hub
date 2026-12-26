import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { DeviceManager } from '../src/devices.js';
import { PgDeviceStore } from '../src/pgStore.js';
import { migrate } from '../src/db.js';
import { pool, startHub } from './helpers.js';

after(() => pool.end());

describe('pairing and access', () => {
  let t: Awaited<ReturnType<typeof startHub>>;
  beforeEach(async () => (t = await startHub()));
  afterEach(() => t.close());

  it('refuses to pair when no session is open', async () => {
    const r = await t.api('POST', '/v1/pair', { body: { name: 'x', code: '123456' } });
    assert.equal(r.status, 401);
    assert.equal(r.json.error.code, 'bad_pairing');
  });

  it('the typed 6-digit code works once only', async () => {
    const p = (await t.api('POST', '/v1/admin/pairing')).json;
    assert.match(p.code, /^\d{6}$/);
    const ok = await t.api('POST', '/v1/pair', { body: { name: 'Laptop 2', platform: 'windows', code: p.code } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.hubId, 'test-hub');
    assert.equal((await t.api('POST', '/v1/pair', { body: { name: 'Again', code: p.code } })).status, 401);
  });

  it('the QR token works, and the QR link names every LAN address', async () => {
    const p = (await t.api('POST', '/v1/admin/pairing')).json;
    assert.match(p.links[0], /^cliphub:\/\/pair\?host=192\.168\.1\.20&port=\d+&token=[0-9a-f]+&hub=test-hub/);
    const ok = await t.api('POST', '/v1/pair', { body: { name: 'Phone', platform: 'android', token: p.token } });
    assert.equal(ok.status, 200);
    assert.equal((await t.api('GET', '/v1/me', { token: ok.json.deviceToken })).json.platform, 'android');
  });

  it('five wrong codes lock pairing, even for the right code', async () => {
    const p = (await t.api('POST', '/v1/admin/pairing')).json;
    const wrong = p.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.equal((await t.api('POST', '/v1/pair', { body: { name: 'x', code: wrong } })).status, 401);
    const locked = await t.api('POST', '/v1/pair', { body: { name: 'x', code: p.code } });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.error.code, 'pairing_locked');
  });

  it('a pairing session expires', async () => {
    const dm = new DeviceManager(new PgDeviceStore(pool), { pairingTtlMs: 40 });
    const s = dm.createPairing();
    await new Promise((r) => setTimeout(r, 80));
    await assert.rejects(dm.pair({ name: 'x', platform: 'other', code: s.code }), /wrong or expired/);
  });

  it('device tokens are stored only as hashes', async () => {
    const d = await t.pairDevice('Laptop 2');
    const row = (await pool.query('select token_hash from devices')).rows[0];
    assert.notEqual(row.token_hash, d.token);
    assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  });

  it('bad requests get clean errors', async () => {
    assert.equal((await t.api('POST', '/v1/pair', { body: { name: '' } })).status, 400);
    assert.equal((await t.api('POST', '/v1/pair', { body: { name: 'x', code: '123456', token: 'a'.repeat(20) } })).status, 400);
    assert.equal((await t.api('GET', '/v1/items')).status, 401);
    assert.equal((await t.api('GET', '/v1/items', { token: 'nope' })).status, 401);
  });

  it('only LAN addresses are answered, and admin endpoints only from this computer', async () => {
    const pub = await t.hub.app.inject({ method: 'GET', url: '/health', remoteAddress: '8.8.8.8' });
    assert.equal(pub.statusCode, 403);
    assert.equal(pub.json().error.code, 'lan_only');
    const lan = await t.hub.app.inject({ method: 'POST', url: '/v1/admin/pairing', remoteAddress: '192.168.1.77' });
    assert.equal(lan.statusCode, 403);
    assert.equal(lan.json().error.code, 'local_only');
    const phone = await t.hub.app.inject({ method: 'GET', url: '/health', remoteAddress: '192.168.1.77' });
    assert.equal(phone.statusCode, 200);
  });

  it('migrations can run again without doing anything', async () => {
    assert.deepEqual(await migrate(pool), []);
  });
});
