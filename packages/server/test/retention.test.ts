import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { DEFAULT_RETENTION } from '../src/hub.js';
import { openWs, pool, startHub, waitUntil } from './helpers.js';

after(() => pool.end());

describe('history limits', () => {
  it('default to 100 items and 15 days', () => {
    assert.deepEqual({ ...DEFAULT_RETENTION }, { maxItems: 100, days: 15 });
  });

  it('with the defaults: the newest 100 unpinned items stay, pinned items stay, items unused for 15 days go', async () => {
    const t = await startHub({ retention: false });
    try {
      const d = await t.pairDevice('Laptop');
      const pinned = (await t.copy(d, 'pinned forever')).json.item;
      await t.api('PATCH', `/v1/items/${pinned.id}`, { token: d.token, body: { pinned: true } });
      for (let i = 1; i <= 105; i++) await t.copy(d, `item ${i}`);
      await pool.query("update items set last_used_at = now() - interval '16 days' where content = 'item 90'");
      await pool.query("update items set last_used_at = now() - interval '14 days' where content = 'item 91'");
      const removed = await t.hub.history.prune(DEFAULT_RETENTION.maxItems, DEFAULT_RETENTION.days);
      assert.equal(removed, 5 + 1); // items 1-5 are beyond the newest 100, and item 90 is older than 15 days
      const left = (await t.api('GET', '/v1/items?limit=200', { token: d.token })).json.items as any[];
      assert.equal(left.length, 100); // 99 unpinned + the pinned one
      assert.ok(left.some((i) => i.content === 'pinned forever'));
      assert.ok(left.some((i) => i.content === 'item 91')); // 14 days: kept
      assert.ok(!left.some((i) => i.content === 'item 90')); // 16 days: gone
      assert.ok(!left.some((i) => i.content === 'item 5'));
      assert.ok(left.some((i) => i.content === 'item 6'));
    } finally {
      await t.close();
    }
  });

  it('copying an old item again restarts its 15 days', async () => {
    const t = await startHub({ retention: false });
    try {
      const d = await t.pairDevice('Laptop');
      await t.copy(d, 'old but useful');
      await t.copy(d, 'filler');
      await pool.query("update items set last_used_at = now() - interval '20 days'");
      await t.copy(d, 'old but useful'); // re-copy: bumped, last_used_at = now
      await t.hub.history.prune(100, 15);
      assert.deepEqual((await t.api('GET', '/v1/items', { token: d.token })).json.items.map((i: any) => i.content), ['old but useful']);
    } finally {
      await t.close();
    }
  });

  it('the item limit is enforced right after a new copy, and connected devices are told', async () => {
    const t = await startHub({ retention: { maxItems: 3, days: 15, everyMs: 3_600_000 } });
    try {
      const d = await t.pairDevice('Laptop');
      const s = openWs(t.port, d.token);
      await s.opened;
      for (let i = 1; i <= 5; i++) await t.copy(d, `n${i}`);
      await waitUntil(async () => (await t.api('GET', '/v1/items', { token: d.token })).json.items.length === 3);
      assert.deepEqual((await t.api('GET', '/v1/items', { token: d.token })).json.items.map((i: any) => i.content), ['n5', 'n4', 'n3']);
      await waitUntil(() => s.events.filter((e) => e.type === 'item.deleted').length >= 2);
      s.ws.close();
    } finally {
      await t.close();
    }
  });
});
