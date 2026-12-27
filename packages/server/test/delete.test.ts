import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { openWs, pool, startHub, waitUntil } from './helpers.js';

after(() => pool.end());
const appJs = fs.readFileSync(new URL('../src/web/app.js', import.meta.url), 'utf8');

describe('select and delete', () => {
  let t: Awaited<ReturnType<typeof startHub>>;
  let d: { token: string };
  const open: JSDOM[] = [];
  beforeEach(async () => {
    t = await startHub();
    d = await t.pairDevice('Other');
    for (const c of ['apple', 'banana', 'cherry']) await t.copy(d, c);
  });
  afterEach(async () => {
    open.splice(0).forEach((x) => x.window.close());
    await t.close();
  });
  const list = async () => ((await t.api('GET', '/v1/items', { token: d.token })).json.items as any[]);
  const names = async () => (await list()).map((i) => i.content);
  const del = (ids: unknown, token = d.token) => t.api('POST', '/v1/items/delete', { token, body: { ids } });

  it('deletes exactly the given ids, ignores missing ones and sends one resync', async () => {
    const [cherry, , apple] = await list();
    const s = openWs(t.port, d.token);
    await s.opened;
    const r = await del([cherry.id, apple.id, '00000000-0000-4000-8000-000000000000']);
    assert.equal(r.json.deleted, 2);
    assert.deepEqual(await names(), ['banana']);
    await s.waitFor((e) => e.type === 'resync');
    assert.equal(s.events.filter((e) => e.type === 'resync').length, 1);
    s.ws.close();
  });

  it('refuses bad input and devices that may not send', async () => {
    const id = (await list())[0].id;
    for (const bad of [[], 'x', [1], ['nope'], Array(201).fill(id)]) assert.equal((await del(bad)).status, 400);
    const ro = await t.pairDevice('Reader', 'RECEIVE_ONLY');
    assert.equal((await del([id], ro.token)).status, 403);
    assert.equal((await names()).length, 3);
  });

  /** Waits until the page has handled the hub's reply, so it is not closed mid-request. */
  async function finished(p: { $: (id: string) => any }) {
    await waitUntil(() => p.$('toast').textContent.startsWith('Deleted'));
    await new Promise((r) => setTimeout(r, 200));
  }

  async function page() {
    const html = await (await fetch(t.base + '/')).text();
    const dom = new JSDOM(html, { url: t.base + '/', runScripts: 'outside-only', pretendToBeVisual: true });
    open.push(dom);
    const w = dom.window as any;
    w.fetch = (p: string, o: RequestInit) => fetch(new URL(p, t.base), o);
    w.answer = true;
    w.asked = [];
    w.confirm = (q: string) => (w.asked.push(q), w.answer);
    w.eval(appJs);
    const $ = (id: string) => w.document.getElementById(id);
    const boxes = () => [...w.document.querySelectorAll('[role=checkbox]')] as any[];
    await waitUntil(() => $('status').textContent === 'Connected' && $('latest').textContent.includes('cherry'));
    return { w, $, boxes };
  }

  it('asks before deleting, and cancelling deletes nothing', async () => {
    const p = await page();
    p.$('select').click();
    assert.equal(p.$('delete').disabled, true);
    p.boxes()[1].click();
    p.w.answer = false;
    p.$('delete').click();
    assert.match(p.w.asked[0], /Delete 1 item\?/);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await names()).length, 3);
    p.w.answer = true;
    p.$('delete').click();
    await waitUntil(async () => (await names()).join() === 'cherry,apple');
    await finished(p);
  });

  it('select all covers only the search matches', async () => {
    const p = await page();
    p.$('search').value = 'an';
    p.$('search').dispatchEvent(new p.w.Event('input'));
    p.$('select').click();
    p.$('selectAll').click();
    assert.equal(p.$('count').textContent, '1 selected');
    p.$('delete').click();
    await waitUntil(async () => (await names()).join() === 'cherry,apple');
    await finished(p);
  });

  it('a copy that arrives during selection stays unticked and survives', async () => {
    const p = await page();
    p.$('select').click();
    p.$('selectAll').click();
    await t.copy(d, 'date');
    await waitUntil(() => p.boxes().length === 4);
    assert.equal(p.$('count').textContent, '3 selected');
    p.$('delete').click();
    await waitUntil(async () => (await names()).join() === 'date');
    await finished(p);
    assert.equal(p.$('select').hidden, false);
    assert.equal(p.boxes().length, 0);
  });
});
