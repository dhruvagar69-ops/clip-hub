import {
  CreateItemResponseSchema,
  DeviceInfoSchema,
  ListItemsResponseSchema,
  PairResponseSchema,
  type PairRequest,
} from '@cliphub/protocol';
import { z } from 'zod';

export class HubApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The hub could not be reached at all (timeout, refused, no route). */
export class NetworkError extends Error {}

/** Worth trying again later: the hub is unreachable, restarting, or its database is down. */
export const isRetryable = (e: unknown) => e instanceof NetworkError || (e instanceof HubApiError && (e.status >= 500 || e.status === 429));

export interface HubTarget {
  host: string;
  port: number;
  token?: string;
}

export class HubApi {
  constructor(
    private t: HubTarget,
    private timeoutMs = 5000,
  ) {}

  get base() {
    return `http://${this.t.host}:${this.t.port}`;
  }

  wsUrl() {
    return `ws://${this.t.host}:${this.t.port}/v1/ws?token=${encodeURIComponent(this.t.token ?? '')}`;
  }

  private async request<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown, auth = true): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: {
          ...(auth && this.t.token ? { Authorization: `Bearer ${this.t.token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new NetworkError((e as Error).message);
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) throw new HubApiError(res.status, json?.error?.code ?? `http_${res.status}`, json?.error?.message ?? text);
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new HubApiError(502, 'bad_response', 'the hub sent something this version does not understand');
    return parsed.data;
  }

  async alive(): Promise<boolean> {
    try {
      const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(this.timeoutMs) });
      return ((await r.json()) as any)?.app === 'cliphub';
    } catch {
      return false;
    }
  }

  static pair(target: Omit<HubTarget, 'token'>, req: Omit<PairRequest, 'platform'> & { platform: PairRequest['platform'] }) {
    return new HubApi(target).request('POST', '/v1/pair', PairResponseSchema, req, false);
  }

  /** Hub computer only: opens a pairing session on the local hub and returns its one-time token. */
  static async localPairingToken(port: number): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${port}/v1/admin/pairing`, { method: 'POST', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new HubApiError(res.status, 'admin_failed', 'could not open a pairing session on this computer');
    return ((await res.json()) as { token: string }).token;
  }

  me() {
    return this.request('GET', '/v1/me', DeviceInfoSchema);
  }

  /** Removes this device from the hub: its token stops working at once. */
  disconnect() {
    return this.request('DELETE', '/v1/me', z.null());
  }

  list(q: { limit?: number; sinceSeq?: number } = {}) {
    const p = new URLSearchParams();
    if (q.limit !== undefined) p.set('limit', String(q.limit));
    if (q.sinceSeq !== undefined) p.set('sinceSeq', String(q.sinceSeq));
    return this.request('GET', `/v1/items?${p}`, ListItemsResponseSchema);
  }

  create(content: string, queuedMs?: number) {
    return this.request('POST', '/v1/items', CreateItemResponseSchema, { content, queuedMs });
  }

  use(id: string) {
    return this.request('POST', `/v1/items/${id}/use`, CreateItemResponseSchema.pick({ item: true }).passthrough());
  }
}
