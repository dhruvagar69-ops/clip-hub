import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { openWs, pool, startHub, waitUntil } from './helpers.js';

after(() => pool.end());
const appJs = fs.readFileSync(new URL('../src/web/app.js', import.meta.url), 'utf8');

describe('disconnecting devices', () => {
  let t: Awaited<ReturnType<typeof startHub>>;
  const open: JSDOM[] = [];
  beforeEach(async () => (t = await startHub()));
  afterEach(async () => {
    open.splice(0).forEach((d) => d.window.close());
    await t.close();
  });

  it('a device can remove itself in any mode: its token dies, its socket closes, others are untouched', async () => {
    const phone = await t.pairDevice('Phone');
    const laptop = await t.pairDevice('Laptop');
    const off = await t.pairDevice('Switched off', 'DISABLED');
    const s = openWs(t.port, phone.token);
    await s.opened;
    assert.equal((await t.api('DELETE', '/v1/me', { token: phone.token })).status, 204);
    await s.closed;
    assert.equal((await t.api('GET', '/v1/me', { token: phone.token })).status, 401);
    assert.equal((await t.api('DELETE', '/v1/me', { token: off.token })).status, 204); // even a disabled device can leave
    assert.equal((await t.api('GET', '/v1/me', { token: laptop.token })).status, 200);
    const names = ((await t.api('GET', '/v1/admin/devices')).json.devices as any[]).map((d) => d.name);
    assert.deepEqual(names, ['Laptop']);
    assert.equal((await t.api('DELETE', '/v1/me')).status, 401); // needs a valid token
  });

  /** Runs the real page script in a simulated browser. `host` makes it look like a phone (any non-loopback address). */
  async function browser(opts: { hash?: string; host?: string; token?: string; slowMe?: number } = {}) {
    const host = opts.host ?? `127.0.0.1:${t.port}`;
    const html = await (await fetch(t.base + '/')).text();
    const dom = new JSDOM(html, { url: `http://${host}/${opts.hash ?? ''}`, runScripts: 'outside-only', pretendToBeVisual: true });
    open.push(dom);
    const w = dom.window as any;
    w.fetch = async (p: string, o: RequestInit) => {
      if (opts.slowMe && p === '/v1/me') await new Promise((r) => setTimeout(r, opts.slowMe)); // the page learns who it is late
      return fetch(new URL(p, t.base), o);
    };
    const Native = w.WebSocket;
    w.WebSocket = class extends Native {
      constructor(url: string) {
        super(url.replace(host, `127.0.0.1:${t.port}`));
      }
    };
    w.confirm = () => true;
    if (opts.token) w.localStorage.setItem('cliphub.token', opts.token);
    w.eval(appJs);
    const $ = (id: string) => w.document.getElementById(id);
    return { w, $ };
  }

  it('the dashboard lists every device and its Disconnect button removes it; its own row has none', async () => {
    const phone = await t.pairDevice('My phone', 'SYNC', 'android');
    const page = await browser();
    await waitUntil(() => page.$('status').textContent === 'Connected');
    await waitUntil(() => page.$('devices').children.length === 2);
    const rows = [...page.$('devices').children] as any[];
    const phoneRow = rows.find((r) => r.textContent.includes('My phone'));
    const dashRow = rows.find((r) => r.textContent.includes('This dashboard'));
    assert.ok(phoneRow && dashRow);
    assert.equal(dashRow.querySelector('button'), null);
    assert.equal(page.$('self').hidden, true, 'the hub computer has no "disconnect this device" button');
    phoneRow.querySelector('button').click();
    await waitUntil(async () => (await t.api('GET', '/v1/me', { token: phone.token })).status === 401);
    await waitUntil(() => page.$('devices').children.length === 1);
  });

  it('the dashboard never offers to disconnect itself, even while it is still finding out which device it is', async () => {
    await t.pairDevice('My phone', 'SYNC', 'android');
    const page = await browser({ slowMe: 400 });
    const dashboardRowHadButton: boolean[] = [];
    const watch = setInterval(() => {
      const row = ([...page.$('devices').children] as any[]).find((r) => r.textContent.includes('Dashboard'));
      if (row) dashboardRowHadButton.push(!!row.querySelector('button'));
    }, 10);
    await waitUntil(() => ([...page.$('devices').children] as any[]).some((r) => r.textContent.includes('This dashboard')), 8000);
    clearInterval(watch);
    assert.equal(dashboardRowHadButton.includes(true), false, 'the dashboard row showed a Disconnect button for itself');
  });

  it('the phone page has a Disconnect button that removes it from the hub and returns to pairing', async () => {
    const token = (await t.api('POST', '/v1/admin/pairing')).json.token;
    const page = await browser({ host: '192.168.1.50:8765', hash: `#pair=${token}` });
    await waitUntil(() => page.$('status').textContent === 'Connected');
    assert.equal(page.$('self').hidden, false);
    assert.equal(page.$('admin').hidden, true, 'a phone cannot manage other devices');
    const phoneToken = page.w.localStorage.getItem('cliphub.token');
    page.$('disconnect').click();
    await waitUntil(() => page.$('pairing').hidden === false);
    assert.equal(page.w.localStorage.getItem('cliphub.token'), null);
    assert.equal((await t.api('GET', '/v1/me', { token: phoneToken })).status, 401);
    assert.equal(((await t.api('GET', '/v1/admin/devices')).json.devices as any[]).length, 0);
  });

  it('a phone that is disconnected from the laptop notices, instead of retrying forever', async () => {
    const token = (await t.api('POST', '/v1/admin/pairing')).json.token;
    const page = await browser({ host: '192.168.1.50:8765', hash: `#pair=${token}` });
    await waitUntil(() => page.$('status').textContent === 'Connected');
    const id = ((await t.api('GET', '/v1/admin/devices')).json.devices as any[])[0].id;
    await t.api('DELETE', `/v1/admin/devices/${id}`);
    await waitUntil(() => page.$('pairing').hidden === false);
    assert.equal(page.$('toast').textContent, 'This device was disconnected');
    assert.equal(page.w.localStorage.getItem('cliphub.token'), null);
  });
});
