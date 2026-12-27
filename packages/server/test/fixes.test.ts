import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { PgItemStore } from '../src/pgStore.js';
import { openWs, pool, startHub, waitUntil } from './helpers.js';

after(() => pool.end());

async function page(t: Awaited<ReturnType<typeof startHub>>, token: string) {
  const dom = new JSDOM(await (await fetch(t.base)).text(), { url: `${t.base}/`, runScripts: 'outside-only' });
  const w = dom.window as any;
  w.fetch = (p: string, o: any) => fetch(new URL(p, t.base), o);
  w.localStorage.setItem('cliphub.token', token);
  w.eval(fs.readFileSync(new URL('../src/web/app.js', import.meta.url), 'utf8'));
  return { w, $: (id: string) => w.document.getElementById(id) };
}

it('3: a NUL character is a 400, not a server error', async () => {
  const t = await startHub();
  try {
    const d = await t.pairDevice('d');
    assert.equal((await t.copy(d, 'a\u0000b')).status, 400);
  } finally { await t.close(); }
});

it('4: any text under 500 KB is accepted, however much JSON escaping it needs', async () => {
  const t = await startHub();
  try {
    const d = await t.pairDevice('d');
    assert.equal((await t.copy(d, '\n'.repeat(300 * 1024))).status, 200);
    assert.equal((await t.copy(d, '\u0001'.repeat(499 * 1024))).status, 200);
    assert.equal((await t.copy(d, 'x'.repeat(510 * 1024))).status, 413);
  } finally { await t.close(); }
});

it('6: a database error while a socket connects does not go unhandled', async () => {
  class Flaky extends PgItemStore {
    down = false;
    override async latestSeq() { if (this.down) throw new Error('ECONNREFUSED'); return super.latestSeq(); }
  }
  const items = new Flaky(pool);
  const t = await startHub({ items });
  try {
    const d = await t.pairDevice('d');
    items.down = true;
    const s = openWs(t.port, d.token);
    await s.opened;
    await s.waitFor((e) => e.type === 'hello'); // without the fix this rejects inside the hub and the test fails
    s.ws.close();
  } finally { await t.close(); }
});

it('5: a send-only page does not claim the hub is unreachable', async () => {
  const t = await startHub();
  let p: Awaited<ReturnType<typeof page>> | undefined;
  try {
    const d = await t.pairDevice('s', 'SEND_ONLY');
    p = await page(t, d.token);
    await waitUntil(() => p!.$('status').textContent === 'Connected, send only');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(p.$('status').textContent, 'Connected, send only');
  } finally { p?.w.close(); await t.close(); }
});

it('7: search finds items older than the 100 the page loads', async () => {
  const t = await startHub();
  let p: Awaited<ReturnType<typeof page>> | undefined;
  try {
    const d = await t.pairDevice('d');
    const old = (await t.copy(d, 'needle')).json.item;
    await t.api('PATCH', `/v1/items/${old.id}`, { token: d.token, body: { pinned: true } });
    for (let i = 0; i < 100; i++) await t.copy(d, 'filler ' + i);
    p = await page(t, d.token);
    await waitUntil(() => p!.$('status').textContent === 'Connected');
    p.$('search').value = 'needle';
    p.$('search').dispatchEvent(new p.w.Event('input'));
    await waitUntil(() => p!.$('list').textContent.includes('needle'));
  } finally { p?.w.close(); await t.close(); }
});

it('2: a queued copy older than the latest one is filed in history, not made current', async () => {
  const t = await startHub();
  try {
    const d = await t.pairDevice('d');
    await t.copy(d, 'newer');
    const s = openWs(t.port, d.token);
    await s.opened;
    const late = await t.api('POST', '/v1/items', { token: d.token, body: { content: 'queued earlier', queuedMs: 60_000 } });
    assert.equal(late.json.status, 'filed');
    const list = (await t.api('GET', '/v1/items', { token: d.token })).json.items as any[];
    assert.deepEqual(list.map((i) => i.content), ['newer', 'queued earlier']);
    await s.waitFor((e) => e.type === 'resync');
    assert.equal(s.events.some((e) => e.type === 'item'), false);
    s.ws.close();
  } finally { await t.close(); }
});
