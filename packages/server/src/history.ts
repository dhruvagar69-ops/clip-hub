import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { MAX_CONTENT_BYTES, type Item, type ItemType, type ListQuery, type ServerEvent } from '@cliphub/protocol';
import { HubError } from './errors.js';
import type { ItemStore } from './ports.js';

export interface Actor {
  id: string;
  name: string;
}

/**
 * The history manager: all rules about clipboard items live here, with no HTTP and no database in sight.
 * Emits 'event' (a ServerEvent) whenever something changes, for the hub to broadcast.
 */
export class HistoryManager extends EventEmitter {
  constructor(private store: ItemStore) {
    super();
  }

  static hash(content: string): string {
    return createHash('sha256').update(content, 'utf8').digest('hex');
  }

  static classify(content: string): ItemType {
    return /^https?:\/\/\S+$/i.test(content.trim()) ? 'url' : 'text';
  }

  private publish(event: ServerEvent) {
    this.emit('event', event);
  }

  /** A device copied something. Same text again moves the old item to the top instead of adding a duplicate. */
  async add(actor: Actor, content: string, ageMs = 0) {
    // PostgreSQL text cannot hold NUL, and a 500 would make clients retry it forever.
    if (content.includes('\u0000')) throw new HubError(400, 'invalid_content', 'text containing a NUL character cannot be stored');
    const size = Buffer.byteLength(content, 'utf8');
    if (size > MAX_CONTENT_BYTES) throw new HubError(413, 'too_large', `clip is larger than ${MAX_CONTENT_BYTES / 1024} KB`);
    const result = await this.store.upsert({
      hash: HistoryManager.hash(content),
      content,
      type: HistoryManager.classify(content),
      size,
      deviceId: actor.id,
      deviceName: actor.name,
      ageMs,
    });
    // An old copy that arrived late only joins the history: nobody's clipboard should change for it.
    if (result.status === 'filed') this.publish({ type: 'resync' });
    else if (result.status !== 'duplicate') this.publish({ type: 'item', item: result.item, status: result.status });
    return result;
  }

  /** The user picked an old item to use again: it becomes the latest and every device hears about it. */
  async use(id: string): Promise<Item> {
    const item = await this.store.bump(id);
    if (!item) throw new HubError(404, 'not_found', 'no such item');
    this.publish({ type: 'item', item, status: 'bumped' });
    return item;
  }

  list(query: Pick<ListQuery, 'limit' | 'offset' | 'q' | 'pinned' | 'sinceSeq'>) {
    return this.store.list(query);
  }

  latestSeq() {
    return this.store.latestSeq();
  }

  async setPinned(id: string, pinned: boolean): Promise<Item> {
    const item = await this.store.setPinned(id, pinned);
    if (!item) throw new HubError(404, 'not_found', 'no such item');
    this.publish({ type: 'item.updated', item });
    return item;
  }

  async remove(id: string): Promise<void> {
    if (!(await this.store.remove(id))) throw new HubError(404, 'not_found', 'no such item');
    this.publish({ type: 'item.deleted', id });
  }

  /** The user's selection. One 'resync' for the lot, so clients refetch once instead of once per item. */
  async removeMany(ids: string[]): Promise<number> {
    const n = await this.store.removeMany(ids);
    if (n > 0) this.publish({ type: 'resync' });
    return n;
  }

  async clear(includePinned = false): Promise<number> {
    const n = await this.store.clear(includePinned);
    if (n > 0) this.publish({ type: 'resync' });
    return n;
  }

  /** Retention: keep at most maxItems unpinned items and nothing unused for more than retentionDays. */
  async prune(maxItems: number, retentionDays: number): Promise<number> {
    const ids = await this.store.prune(maxItems, retentionDays);
    if (ids.length > 50) this.publish({ type: 'resync' });
    else for (const id of ids) this.publish({ type: 'item.deleted', id });
    return ids.length;
  }
}
