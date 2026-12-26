import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { isAllowedHost, lanAddresses } from '../src/net.js';
import { pool, startHub, waitUntil } from './helpers.js';

after(() => pool.end());
const appJs = fs.readFileSync(new URL('../src/web/app.js', import.meta.url), 'utf8');

describe('web page', () => {
  let t: Awaited<ReturnType<typeof startHub>>;
  const open: JSDOM[] = [];
  beforeEach(async () => (t = await startHub()));
  afterEach(async () => {
    open.splice(0).forEach((d) => d.window.close());
    await t.close();
  });

  /** Runs the real page script in a simulated browser against the real hub. */
  async function browser(hash = '') {
    const html = await (await fetch(t.base + '/')).text();
    const dom = new JSDOM(html, { url: `${t.base}/${hash}`, runScripts: 'outside-only', pretendToBeVisual: true });
    open.push(dom);
    const copied: string[] = [];
    const w = dom.window as any;
    w.fetch = (p: string, o: RequestInit) => fetch(new URL(p, t.base), o);
    w.document.execCommand = () => (copied.push((w.document.querySelector('body > textarea') as any).value), true);
    w.eval(appJs);
    const $ = (id: string) => w.document.getElementById(id);
    await waitUntil(() => $('status').textContent === 'Connected');
    return { w, $, copied };
  }

  it('is served with a strict policy, and refuses requests made through a foreign domain name', async () => {
    const page = await fetch(t.base + '/');
    assert.match(page.headers.get('content-security-policy')!, /default-src 'self'/);
    assert.match((await fetch(t.base + '/app.js')).headers.get('content-type')!, /javascript/);
    const rebound = await t.hub.app.inject({ method: 'GET', url: '/', headers: { host: 'evil.example' } });
    assert.equal(rebound.statusCode, 403);
    const foreign = await t.hub.app.inject({ method: 'POST', url: '/v1/admin/pairing', headers: { host: '127.0.0.1:8765', origin: 'http://evil.example' } });
    assert.equal(foreign.statusCode, 403);
    const own = await t.hub.app.inject({ method: 'POST', url: '/v1/admin/pairing', headers: { host: '127.0.0.1:8765', origin: 'http://127.0.0.1:8765' } });
    assert.equal(own.statusCode, 200);
    assert.match(own.json().webLinks[0], /^http:\/\/192\.168\.1\.20:\d+\/#pair=[0-9a-f]{48}$/);
    assert.match(own.json().qr[0], /^data:image\/png;base64,/);
    assert.equal(isAllowedHost('192.168.1.20:8765'), true);
    assert.equal(isAllowedHost('[::1]:8765'), true);
    assert.equal(isAllowedHost('example.com'), false);
  });

  it('picks the Wi-Fi address over virtual adapters', () => {
    const nic = (address: string) => [{ address, family: 'IPv4', internal: false }] as any;
    assert.deepEqual(
      lanAddresses({ 'vEthernet (WSL)': nic('172.20.0.1'), Ethernet: nic('10.0.0.4'), 'Wi-Fi': nic('192.168.1.50') }),
      ['192.168.1.50', '10.0.0.4'],
    );
  });

  it('pairs from the QR link, shows new copies live, copies on tap, and sends pasted text', async () => {
    const other = await t.pairDevice('Laptop');
    await t.copy(other, 'older');
    const token = (await t.api('POST', '/v1/admin/pairing')).json.token;
    const page = await browser(`#pair=${token}`);
    assert.equal(page.w.location.hash, '', 'the one-time token is removed from the address bar');
    await waitUntil(() => page.$('latest').textContent.includes('older'));

    await t.copy(other, '<img src=x onerror=alert(1)>');
    await waitUntil(() => page.$('latest').textContent.includes('<img src=x'));
    assert.equal(page.w.document.querySelector('img'), null, 'clipboard text is never turned into HTML');

    page.$('list').querySelector('button').click(); // the older item
    assert.deepEqual(page.copied, ['older']);
    await waitUntil(() => page.$('latest').textContent.includes('older')); // and it became the latest everywhere

    page.$('text').value = 'typed on the phone';
    page.$('sendForm').dispatchEvent(new page.w.Event('submit', { cancelable: true }));
    await waitUntil(async () => (await t.api('GET', '/v1/items', { token: other.token })).json.items[0].content === 'typed on the phone');
  });

  it('on the hub computer it pairs by itself and offers the phone QR code', async () => {
    const page = await browser();
    assert.equal(page.$('admin').hidden, false);
    page.$('addPhone').click();
    await waitUntil(() => page.$('qr').querySelector('img'));
  });
});
