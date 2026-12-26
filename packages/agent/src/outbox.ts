export interface OutboxEntry {
  content: string;
  queuedAt: number;
}

/**
 * Copies made while the hub is unreachable wait here, in memory only (clipboard text is not written to disk).
 * Bounded in size and age, so an hour-old copy never surprises anyone by arriving later.
 */
export class Outbox {
  private items: OutboxEntry[] = [];
  constructor(
    private max = 20,
    private ttlMs = 60 * 60_000,
    private now: () => number = Date.now,
  ) {}

  get size() {
    this.expire();
    return this.items.length;
  }

  push(content: string) {
    this.expire();
    this.items = this.items.filter((e) => e.content !== content); // the same text twice is one pending copy, newest position
    this.items.push({ content, queuedAt: this.now() });
    while (this.items.length > this.max) this.items.shift();
  }

  peek(): OutboxEntry | undefined {
    this.expire();
    return this.items[0];
  }

  shift() {
    return this.items.shift();
  }

  private expire() {
    const cutoff = this.now() - this.ttlMs;
    this.items = this.items.filter((e) => e.queuedAt >= cutoff);
  }
}
