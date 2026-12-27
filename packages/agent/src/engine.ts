import { EventEmitter } from 'node:events';
import { CLIENT_SILENCE_MS, MAX_CONTENT_BYTES, ServerEventSchema, modeCaps, type Item, type Mode } from '@cliphub/protocol';
import { HubApi, HubApiError } from './hubApi.js';
import { Outbox } from './outbox.js';
import type { ClipboardPort } from './ports.js';
import { byteLength, normalize, sameClip, toNative } from './text.js';

export type EngineState = 'connecting' | 'online' | 'offline' | 'unpaired' | 'stopped';

export interface EngineConfig {
  host: string;
  port: number;
  deviceToken: string;
  deviceId: string;
  hubId: string;
  autoApply?: boolean;
}

export interface EngineOptions {
  clipboard: ClipboardPort;
  pollMs?: number;
  silenceMs?: number;
  backoffMs?: number[];
  jitter?: number;
  stableMs?: number;
  modePollMs?: number;
  recentCount?: number;
  applyFreshMs?: number;
  WebSocketImpl?: typeof WebSocket;
}

// The hub echoes our own copy back within milliseconds. This window only has to cover that.
const ECHO_WINDOW_MS = 3000;
// A copy sent later than this waited in the outbox, so the hub is told its age.
const QUEUED_AFTER_MS = 2000;

/**
 * The client core, following the "client contract" in docs/architecture.md:
 *  - watches the local clipboard and sends copies through an outbox (retried, idempotent)
 *  - keeps one WebSocket open, with a heartbeat watchdog and reconnect backoff with jitter
 *  - after every (re)connect and on a heartbeat that shows a newer seq, catches up from the hub
 *  - never uploads what it just wrote, what was already on the clipboard at startup, or sensitive clips
 * Events: state, mode, recent, sent, received, unpaired, log. Clip text is never logged.
 */
export class ClientEngine extends EventEmitter {
  readonly api: HubApi;
  state: EngineState = 'connecting';
  mode: Mode = 'SYNC';
  paused = false;
  autoApply: boolean;
  recent: Item[] = [];

  private caps = modeCaps('SYNC');
  private lastSeenSeq: number | null = null;
  private lastText = '';
  private lastToken: number | null = null;
  private sentRecently = new Map<string, number>();
  private outbox = new Outbox();
  private ws: WebSocket | null = null;
  private finishSocket: (() => void) | null = null;
  private stopped = false;
  private tasks: Promise<void>[] = [];
  private ac = new AbortController();
  private flushing = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushAttempt = 0;
  private liveItems = 0; // live item events handled so far: tells a slow catch-up that something newer already arrived
  private catching = false;
  private catchAgain = false;
  private o: Required<Omit<EngineOptions, 'clipboard'>> & { clipboard: ClipboardPort };

  constructor(
    private cfg: EngineConfig,
    opts: EngineOptions,
  ) {
    super();
    this.autoApply = cfg.autoApply ?? true;
    this.api = new HubApi({ host: cfg.host, port: cfg.port, token: cfg.deviceToken });
    this.o = {
      pollMs: 500,
      silenceMs: CLIENT_SILENCE_MS,
      backoffMs: [1000, 2000, 5000, 10_000, 15_000],
      jitter: 0.2,
      stableMs: 30_000,
      modePollMs: 15_000,
      recentCount: 5,
      applyFreshMs: 60_000,
      WebSocketImpl: globalThis.WebSocket,
      ...opts,
    };
  }

  // ---------- lifecycle ----------

  /** Starts working. Never throws: if the hub is down the engine just keeps retrying in the background. */
  async start() {
    const sensitive = this.o.clipboard.isSensitive?.() ?? false;
    if (!sensitive) {
      try {
        this.lastText = normalize((await this.o.clipboard.read()) ?? ''); // whatever is already there is not uploaded
      } catch {}
    }
    this.lastToken = this.o.clipboard.changeToken?.() ?? null;
    this.tasks = [this.connectLoop(), this.watchLoop()];
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.state !== 'unpaired') this.setState('stopped');
    this.ac.abort();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    try {
      this.ws?.close();
    } catch {}
    this.finishSocket?.();
    await Promise.allSettled(this.tasks);
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    this.emit('paused', paused);
  }

  setAutoApply(on: boolean) {
    this.autoApply = on;
    this.emit('autoApply', on);
  }

  get pending() {
    return this.outbox.size;
  }

  private setState(s: EngineState) {
    if (this.state === s) return;
    this.state = s;
    this.emit('state', s);
  }

  private log(msg: string) {
    this.emit('log', msg);
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      if (this.ac.signal.aborted) return resolve();
      const t = setTimeout(resolve, ms);
      this.ac.signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
    });
  }

  private jittered(ms: number) {
    return Math.round(ms * (1 + (Math.random() * 2 - 1) * this.o.jitter));
  }

  private unpaired() {
    if (this.state === 'unpaired') return;
    this.setState('unpaired');
    this.emit('unpaired');
    void this.stop();
  }

  // ---------- sending: clipboard to hub ----------

  /** Queue a copy for the hub. Called by the clipboard watcher, and usable directly. */
  share(text: string) {
    const t = normalize(text);
    if (!t) return;
    if (byteLength(t) > MAX_CONTENT_BYTES) return this.log('clip is too large for the hub, skipped');
    this.noteSent(t);
    this.outbox.push(t);
    void this.flush();
  }

  private noteSent(text: string) {
    const now = Date.now();
    for (const [k, at] of this.sentRecently) if (now - at > ECHO_WINDOW_MS) this.sentRecently.delete(k);
    this.sentRecently.set(text.replace(/\n+$/, ''), now);
  }

  /** True once if we just sent this text (its echo is arriving). Single use, so a later real re-select is not swallowed. */
  private consumeSent(text: string) {
    const key = text.replace(/\n+$/, '');
    const at = this.sentRecently.get(key);
    if (at === undefined) return false;
    this.sentRecently.delete(key);
    return Date.now() - at <= ECHO_WINDOW_MS;
  }

  private async flush() {
    if (this.flushing || this.stopped) return;
    this.flushing = true;
    try {
      for (;;) {
        const entry = this.outbox.peek();
        if (!entry || this.stopped) break;
        if (!this.caps.canSend) {
          this.outbox.shift();
          this.log('this device is not allowed to send, dropped a queued copy');
          continue;
        }
        try {
          const waited = Date.now() - entry.queuedAt;
          const r = await this.api.create(entry.content, waited > QUEUED_AFTER_MS ? waited : undefined);
          this.outbox.shift();
          this.flushAttempt = 0;
          if (r.status === 'duplicate' || r.status === 'filed') this.consumeSent(entry.content); // no echo will come
          else this.emit('sent', { length: entry.content.length });
        } catch (e) {
          if (e instanceof HubApiError && e.status === 401) return this.unpaired();
          if (e instanceof HubApiError && e.status === 403) {
            this.outbox.shift(); // the mode forbids sending: learn the new mode, drop the copy
            await this.refreshMode().catch(() => {});
            continue;
          }
          if (e instanceof HubApiError && (e.status === 400 || e.status === 413)) {
            this.outbox.shift();
            this.log(`the hub refused a copy (${e.code}), dropped it`);
            continue;
          }
          this.scheduleFlush(); // hub unreachable, restarting or database down: try again later, nothing is lost
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private scheduleFlush() {
    if (this.flushTimer || this.stopped) return;
    const base = this.o.backoffMs[Math.min(this.flushAttempt++, this.o.backoffMs.length - 1)]!;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.jittered(base));
  }

  // ---------- watching the local clipboard ----------

  private async watchLoop() {
    while (!this.stopped) {
      await this.sleep(this.o.pollMs);
      if (this.stopped) return;
      const text = await this.observe();
      if (text === null) continue;
      this.lastText = text; // consumed: never reported twice
      if (this.paused || !this.caps.canSend) continue; // seen, but not shared
      this.share(text);
    }
  }

  /** New local clipboard text, or null when nothing changed, it is secret, or it cannot be read right now. */
  private async observe(): Promise<string | null> {
    const cb = this.o.clipboard;
    const token = cb.changeToken?.() ?? null;
    if (token !== null && token === this.lastToken) return null;
    if (cb.isSensitive?.()) {
      this.lastToken = token;
      this.log('skipped a clip marked sensitive');
      return null;
    }
    let raw: string | null;
    try {
      raw = await cb.read();
    } catch {
      return null; // another app may hold the clipboard: lastToken stays, so the next tick retries
    }
    this.lastToken = token;
    if (raw === null) return null;
    const text = normalize(raw);
    if (!text || sameClip(text, this.lastText)) return null;
    return text;
  }

  private async writeLocal(text: string) {
    const previous = this.lastText;
    this.lastText = text; // set first so the watcher recognises our own write
    try {
      await this.o.clipboard.write(toNative(text));
    } catch (e) {
      this.lastText = previous;
      throw e;
    }
  }

  // ---------- receiving: hub to clipboard ----------

  /** The user picked an item from the recent list: put it on this clipboard and make it the latest everywhere. */
  async useItem(id: string) {
    const item = this.recent.find((i) => i.id === id);
    if (!item) return;
    await this.writeLocal(normalize(item.content));
    try {
      await this.api.use(id);
    } catch (e) {
      if (e instanceof HubApiError && e.status === 401) return this.unpaired();
      this.log('copied locally, but could not tell the hub');
    }
  }

  private async applyIncoming(item: Item) {
    if (!this.autoApply || this.paused || !this.caps.canReceive) return;
    const text = normalize(item.content);
    if (!text || sameClip(text, this.lastText) || this.consumeSent(text)) return;
    try {
      await this.writeLocal(text);
      this.emit('received', { from: item.sourceDeviceName, length: text.length });
    } catch (e) {
      this.log(`could not write the clipboard: ${(e as Error).message}`);
    }
  }

  private setRecent(items: Item[]) {
    this.recent = items.slice(0, this.o.recentCount);
    this.emit('recent', this.recent);
  }

  private async refreshRecent() {
    try {
      this.setRecent((await this.api.list({ limit: this.o.recentCount })).items);
    } catch {}
  }

  /** Brings this client up to date with the hub. Safe to call at any time, and calls overlap safely. */
  private async catchUp() {
    if (this.catching) {
      this.catchAgain = true;
      return;
    }
    this.catching = true;
    try {
      do {
        this.catchAgain = false;
        const liveBefore = this.liveItems;
        let candidate: Item | null = null;
        const changed = new Set<string>();
        if (this.lastSeenSeq === null) {
          const r = await this.api.list({ limit: this.o.recentCount });
          this.lastSeenSeq = Math.max(this.lastSeenSeq ?? 0, r.seq); // a live event may have moved it on while we waited
          this.setRecent(r.items);
          candidate = r.items[0] ?? null;
        } else {
          let since = this.lastSeenSeq;
          for (;;) {
            const r = await this.api.list({ sinceSeq: since, limit: 200 });
            for (const it of r.items) {
              since = Math.max(since, it.seq);
              changed.add(it.id);
            }
            if (r.items.length < 200) break;
          }
          this.lastSeenSeq = Math.max(this.lastSeenSeq, since);
          await this.refreshRecent();
          const latest = this.recent[0];
          if (latest && changed.has(latest.id)) candidate = latest;
        }
        // Only a fresh copy is pasted over the clipboard. Older ones just appear in the recent list.
        // (Compares the hub's clock with this one, which is exact when the hub runs on this computer.)
        // If a live event was handled while we were waiting, it is newer than this answer: do not paste over it.
        if (candidate && this.liveItems === liveBefore && Date.now() - Date.parse(candidate.lastUsedAt) <= this.o.applyFreshMs) {
          await this.applyIncoming(candidate);
        }
      } while (this.catchAgain);
    } catch (e) {
      if (e instanceof HubApiError && e.status === 401) this.unpaired();
      else this.log(`catch-up failed, will retry: ${(e as Error).message}`);
    } finally {
      this.catching = false;
    }
  }

  private async onMessage(data: unknown) {
    let json: unknown;
    try {
      json = JSON.parse(String(data));
    } catch {
      return;
    }
    const parsed = ServerEventSchema.safeParse(json);
    if (!parsed.success) return; // an event type from a newer hub: ignore it
    const ev = parsed.data;
    switch (ev.type) {
      case 'hello':
        if (ev.hubId !== this.cfg.hubId) {
          this.log('this is a different hub than the one paired, disconnecting');
          this.ws?.close();
        }
        break;
      case 'heartbeat':
        if (this.lastSeenSeq !== null && ev.seq > this.lastSeenSeq) void this.catchUp(); // missed something
        break;
      case 'item':
        this.liveItems++;
        this.lastSeenSeq = Math.max(this.lastSeenSeq ?? 0, ev.item.seq);
        this.recent = [ev.item, ...this.recent.filter((i) => i.id !== ev.item.id)].slice(0, this.o.recentCount);
        this.emit('recent', this.recent);
        if (ev.status === 'created' && ev.item.sourceDeviceId === this.cfg.deviceId) {
          this.consumeSent(normalize(ev.item.content)); // our own copy coming back: expected, and now used up
          break;
        }
        await this.applyIncoming(ev.item);
        break;
      case 'item.updated':
        if (this.recent.some((i) => i.id === ev.item.id)) {
          this.recent = this.recent.map((i) => (i.id === ev.item.id ? ev.item : i));
          this.emit('recent', this.recent);
        }
        break;
      case 'item.deleted':
        this.recent = this.recent.filter((i) => i.id !== ev.id);
        this.emit('recent', this.recent);
        void this.refreshRecent();
        break;
      case 'resync':
        void this.refreshRecent();
        break;
    }
  }

  // ---------- connection ----------

  private async refreshMode() {
    try {
      const me = await this.api.me();
      if (me.mode !== this.mode) {
        this.mode = me.mode;
        this.caps = modeCaps(me.mode);
        this.emit('mode', me.mode);
      }
    } catch (e) {
      if (e instanceof HubApiError && e.status === 401) this.unpaired();
      throw e;
    }
  }

  private async connectLoop() {
    let attempt = 0;
    while (!this.stopped) {
      this.setState('connecting');
      let lasted = 0;
      try {
        await this.refreshMode();
        if (this.stopped) return;
        if (!this.caps.canReceive) {
          // Send-only: no socket needed. Keep the outbox flowing and watch for a mode change.
          this.setState('online');
          attempt = 0;
          await this.flush();
          await this.sleep(this.o.modePollMs);
          continue;
        }
        const r = await this.runSocket();
        lasted = r.lasted;
        // A socket the hub closed on purpose (revoked, or receiving switched off) should be noticed now, not after the backoff.
        if (r.opened) await this.refreshMode().catch(() => {});
      } catch {
        // unreachable, or unpaired (which stops the loop)
      }
      if (this.stopped) return;
      this.setState('offline');
      attempt = lasted >= this.o.stableMs ? 1 : attempt + 1;
      await this.sleep(this.jittered(this.o.backoffMs[Math.min(attempt - 1, this.o.backoffMs.length - 1)]!));
    }
  }

  private runSocket(): Promise<{ opened: boolean; lasted: number }> {
    return new Promise((resolve) => {
      const t0 = Date.now();
      let opened = false;
      let done = false;
      let lastMessage = Date.now();
      let ws: WebSocket;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(watchdog);
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; // ignore late events from an abandoned socket
        if (this.ws === ws) this.ws = null;
        this.finishSocket = null;
        resolve({ opened, lasted: Date.now() - t0 });
      };
      // The hub sends a heartbeat every 15 s. Silence for much longer means the link is dead even if the OS has not noticed.
      const watchdog = setInterval(() => {
        if (Date.now() - lastMessage > this.o.silenceMs) {
          this.log('no heartbeat from the hub, reconnecting');
          try {
            ws.close();
          } catch {}
          finish();
        }
      }, Math.max(20, Math.min(this.o.silenceMs / 3, 5000)));
      try {
        ws = new this.o.WebSocketImpl(this.api.wsUrl());
      } catch {
        clearInterval(watchdog);
        return resolve({ opened: false, lasted: 0 });
      }
      this.ws = ws;
      this.finishSocket = finish;
      ws.onopen = () => {
        opened = true;
        lastMessage = Date.now();
        this.setState('online');
        void this.catchUp();
        void this.flush();
      };
      ws.onmessage = (e) => {
        lastMessage = Date.now();
        void this.onMessage(e.data);
      };
      ws.onerror = () => {};
      ws.onclose = () => finish();
    });
  }

  // ---------- watching the local clipboard: exposed for the tray ----------
  /** Short single-line text for menus. */
  static preview(item: Item, max = 48): string {
    const one = item.content.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
  }
}
