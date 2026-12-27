import type { DeviceInfo, Item, ItemType, ListQuery, Mode, Platform } from '@cliphub/protocol';

/** Storage interfaces. The history logic only knows these, so PostgreSQL is one adapter among possible ones. */

export interface NewItem {
  hash: string;
  content: string;
  type: ItemType;
  size: number;
  deviceId: string;
  deviceName: string;
  /** How long ago it was copied. Above zero only for copies that waited in a client's outbox. */
  ageMs?: number;
}

export interface ItemStore {
  /** Inserts, or re-copies an existing item to the top. 'duplicate' means it already was the newest item. */
  upsert(item: NewItem): Promise<{ item: Item; status: 'created' | 'bumped' | 'duplicate' | 'filed' }>;
  /** Explicit "use this old item again". Always moves it to the top. */
  bump(id: string): Promise<Item | null>;
  list(query: Pick<ListQuery, 'limit' | 'offset' | 'q' | 'pinned' | 'sinceSeq'>): Promise<Item[]>;
  setPinned(id: string, pinned: boolean): Promise<Item | null>;
  remove(id: string): Promise<boolean>;
  /** Deletes exactly these items; ids that no longer exist are ignored. */
  removeMany(ids: string[]): Promise<number>;
  clear(includePinned: boolean): Promise<number>;
  /** Deletes unpinned items beyond maxItems newest, or unused for retentionDays. Returns the deleted ids. */
  prune(maxItems: number, retentionDays: number): Promise<string[]>;
  latestSeq(): Promise<number>;
}

export interface Device extends DeviceInfo {}

export interface DeviceStore {
  insert(d: { name: string; platform: Platform; tokenHash: string }): Promise<Device>;
  findByTokenHash(hash: string): Promise<Device | null>;
  touch(id: string): Promise<void>;
  setMode(id: string, mode: Mode): Promise<Device | null>;
  revoke(id: string): Promise<boolean>;
  list(): Promise<Device[]>;
}
