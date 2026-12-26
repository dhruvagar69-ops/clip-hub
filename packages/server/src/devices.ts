import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Mode, PairRequest } from '@cliphub/protocol';
import { HubError } from './errors.js';
import type { Device, DeviceStore } from './ports.js';

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
// Comparing digests means the comparison is constant-time and independent of the input length.
const safeEqual = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export interface DeviceManagerOptions {
  pairingTtlMs?: number;
  maxFailed?: number;
  lockMs?: number;
  now?: () => number;
}

interface PairingSession {
  code: string;
  token: string;
  expiresAt: number;
}

/**
 * Device manager: pairing, device tokens, modes and revoking.
 * Emits 'changed' ({ id, mode?, revoked? }) so the hub can close sockets that are no longer allowed.
 */
export class DeviceManager extends EventEmitter {
  private session: PairingSession | null = null;
  private failed = 0;
  private lockedUntil = 0;
  private lastTouch = new Map<string, number>();
  private readonly o: Required<DeviceManagerOptions>;

  constructor(
    private store: DeviceStore,
    opts: DeviceManagerOptions = {},
  ) {
    super();
    this.o = { pairingTtlMs: 5 * 60_000, maxFailed: 5, lockMs: 30_000, now: Date.now, ...opts };
  }

  /** Starts a pairing session: a 6-digit code to type and a long one-time token for the QR code. One at a time. */
  createPairing() {
    this.session = {
      code: String(randomInt(100_000, 1_000_000)),
      token: randomBytes(24).toString('hex'),
      expiresAt: this.o.now() + this.o.pairingTtlMs,
    };
    return { ...this.session, expiresAt: new Date(this.session.expiresAt).toISOString() };
  }

  async pair(req: PairRequest): Promise<{ device: Device; deviceToken: string }> {
    const now = this.o.now();
    if (now < this.lockedUntil) throw new HubError(429, 'pairing_locked', 'too many wrong attempts, wait 30 seconds');
    const s = this.session;
    const ok = !!s && now < s.expiresAt && (req.code !== undefined ? safeEqual(req.code, s.code) : safeEqual(req.token ?? '', s.token));
    if (!ok) {
      if (++this.failed >= this.o.maxFailed) {
        this.failed = 0;
        this.lockedUntil = now + this.o.lockMs;
        this.session = null; // a guessed-at session is thrown away
      }
      throw new HubError(401, 'bad_pairing', 'wrong or expired pairing code');
    }
    this.failed = 0;
    this.session = null; // single use
    const deviceToken = randomBytes(32).toString('hex');
    const device = await this.store.insert({ name: req.name, platform: req.platform, tokenHash: sha256(deviceToken) });
    return { device, deviceToken };
  }

  /** Token to device, or null. last_seen is refreshed at most once a minute. */
  async authenticate(token: string | undefined | null): Promise<Device | null> {
    if (!token) return null;
    const device = await this.store.findByTokenHash(sha256(token));
    if (!device) return null;
    const now = this.o.now();
    if (now - (this.lastTouch.get(device.id) ?? 0) > 60_000) {
      this.lastTouch.set(device.id, now);
      void this.store.touch(device.id).catch(() => {});
    }
    return device;
  }

  list() {
    return this.store.list();
  }

  async setMode(id: string, mode: Mode): Promise<Device> {
    const device = await this.store.setMode(id, mode);
    if (!device) throw new HubError(404, 'not_found', 'no such device');
    this.emit('changed', { id, mode });
    return device;
  }

  async revoke(id: string): Promise<void> {
    if (!(await this.store.revoke(id))) throw new HubError(404, 'not_found', 'no such device');
    this.emit('changed', { id, revoked: true });
  }
}
