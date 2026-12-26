import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { pool, startHub } from './helpers.js';

after(() => pool.end());

describe('clipboard history', () => {
  let t: Awaited<ReturnType<typeof startHub>>;
  let laptop: { id: string; token: string; name: string };
  let phone: { id: string; token: string; name: string };
  const list = async (query = '') => (await t.api('GET', `/v1/items${query}`, { token: laptop.token })).json.items as any[];

  beforeEach(async () => {
    t = await startHub();
    laptop = await t.pairDevice('Laptop 1');
    phone = await t.pairDevice('Phone 1', 'SYNC', 'android');
  });
  afterEach(() => t.close());

  it('stores text with its source device, and recognises URLs', async () => {
    const a = await t.copy(laptop, 'Hello World');
    assert.equal(a.status, 200);
    assert.equal(a.json.status, 'created');
    assert.equal(a.json.item.type, 'text');
    assert.equal(a.json.item.sourceDeviceName, 'Laptop 1');
    assert.equal(a.json.item.pinned, false);
    assert.equal((await t.copy(phone, 'https://example.com/a?b=1')).json.item.type, 'url');
  });

  it('keeps unicode intact', async () => {
    const text = 'héllo 👋 नमस्ते\nline two';
    await t.copy(phone, text);
    assert.equal((await list())[0].content, text);
  });

  it('the same text twice in a row is one duplicate, not a new item (stops echo loops)', async () => {
    const first = await t.copy(laptop, 'same');
    const second = await t.copy(phone, 'same');
    assert.equal(second.json.status, 'duplicate');
    assert.equal(second.json.item.seq, first.json.item.seq);
    assert.equal((await list()).length, 1);
  });

  it('copying an old text again moves it to the top without duplicating', async () => {
    await t.copy(laptop, 'A');
    await t.copy(laptop, 'B');
    const again = await t.copy(phone, 'A');
    assert.equal(again.json.status, 'bumped');
    const items = await list();
    assert.deepEqual(items.map((i) => i.content), ['A', 'B']);
    assert.equal(items[0].sourceDeviceName, 'Phone 1');
    assert.ok(items[0].seq > items[1].seq);
    assert.ok(items[0].lastUsedAt >= items[0].createdAt);
  });

  it('selecting an old item (use) makes it the latest, even if it already is', async () => {
    const a = (await t.copy(laptop, 'A')).json.item;
    await t.copy(laptop, 'B');
    const used = await t.api('POST', `/v1/items/${a.id}/use`, { token: phone.token });
    assert.equal(used.json.item.id, a.id);
    assert.equal((await list())[0].content, 'A');
    const seqBefore = used.json.item.seq;
    const again = await t.api('POST', `/v1/items/${a.id}/use`, { token: phone.token });
    assert.ok(again.json.item.seq > seqBefore);
  });

  it('the recent list is the newest N, newest first', async () => {
    for (let i = 1; i <= 8; i++) await t.copy(laptop, `item ${i}`);
    const recent = await list('?limit=5');
    assert.deepEqual(recent.map((i) => i.content), ['item 8', 'item 7', 'item 6', 'item 5', 'item 4']);
    assert.equal((await list('?limit=5&offset=5')).length, 3);
  });

  it('search is case-insensitive and treats % and _ literally', async () => {
    for (const c of ['Meeting notes', '100% sure', '100 sure', 'a_b', 'axb']) await t.copy(laptop, c);
    assert.deepEqual((await list('?q=MEETING')).map((i) => i.content), ['Meeting notes']);
    assert.deepEqual((await list('?q=100%25')).map((i) => i.content), ['100% sure']);
    assert.deepEqual((await list('?q=a_b')).map((i) => i.content), ['a_b']);
  });

  it('pin, unpin, delete and clear (clear keeps pinned unless asked)', async () => {
    const a = (await t.copy(laptop, 'keep me')).json.item;
    const b = (await t.copy(laptop, 'drop me')).json.item;
    assert.equal((await t.api('PATCH', `/v1/items/${a.id}`, { token: laptop.token, body: { pinned: true } })).json.item.pinned, true);
    assert.deepEqual((await list('?pinned=true')).map((i) => i.content), ['keep me']);
    assert.equal((await t.api('DELETE', `/v1/items/${b.id}`, { token: phone.token })).status, 204);
    assert.equal((await t.api('DELETE', `/v1/items/${b.id}`, { token: phone.token })).status, 404);
    await t.copy(laptop, 'another');
    assert.equal((await t.api('DELETE', '/v1/items', { token: laptop.token })).json.deleted, 1);
    assert.deepEqual((await list()).map((i) => i.content), ['keep me']);
    assert.equal((await t.api('DELETE', '/v1/items?includePinned=true', { token: laptop.token })).json.deleted, 1);
    assert.equal((await list()).length, 0);
  });

  it('sinceSeq returns what changed, oldest first, including re-copies', async () => {
    await t.copy(laptop, 'one');
    const mark = (await t.api('GET', '/v1/items', { token: phone.token })).json.seq;
    await t.copy(laptop, 'two');
    await t.copy(phone, 'one'); // re-copy of an old item counts as a change
    const changes = (await list(`?sinceSeq=${mark}`)).map((i) => i.content);
    assert.deepEqual(changes, ['two', 'one']);
    assert.deepEqual(await list(`?sinceSeq=${(await t.api('GET', '/v1/items', { token: phone.token })).json.seq}`), []);
  });

  it('rejects oversized and malformed clips cleanly', async () => {
    assert.equal((await t.copy(laptop, 'x'.repeat(510 * 1024))).status, 413); // over the 500 KB rule, under the HTTP limit
    assert.equal((await t.copy(laptop, 'x'.repeat(600 * 1024))).status, 413); // over the HTTP body limit
    assert.equal((await t.api('POST', '/v1/items', { token: laptop.token, body: {} })).status, 400);
    assert.equal((await t.api('POST', '/v1/items', { token: laptop.token, body: { content: '' } })).status, 400);
    assert.equal((await t.api('POST', '/v1/items/not-a-uuid/use', { token: laptop.token })).status, 400);
    assert.equal((await t.api('POST', '/v1/items/00000000-0000-4000-8000-000000000000/use', { token: laptop.token })).status, 404);
    assert.equal((await list()).length, 0);
  });

  it('retention keeps pinned items and the newest N, and drops items unused for too long', async () => {
    const pinned = (await t.copy(laptop, 'pinned old')).json.item;
    await t.api('PATCH', `/v1/items/${pinned.id}`, { token: laptop.token, body: { pinned: true } });
    for (let i = 1; i <= 5; i++) await t.copy(laptop, `n${i}`);
    assert.equal(await t.hub.history.prune(2, 30), 3);
    assert.deepEqual((await list()).map((i) => i.content), ['n5', 'n4', 'pinned old']);
    await pool.query("update items set last_used_at = now() - interval '40 days' where content = 'n4'");
    assert.equal(await t.hub.history.prune(100, 30), 1);
    assert.deepEqual((await list()).map((i) => i.content), ['n5', 'pinned old']);
  });
});
