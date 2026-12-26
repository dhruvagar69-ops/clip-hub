import pg from 'pg';
import { migrate } from '../src/db.js';
import { createHub, type HubOptions } from '../src/hub.js';
import { PgDeviceStore, PgItemStore } from '../src/pgStore.js';

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error('Set TEST_DATABASE_URL to a throw-away database whose name ends in _test');
if (!/_test$/.test(new URL(url).pathname.slice(1))) {
  throw new Error('Refusing to run: the tests wipe the database, so its name must end in _test');
}

export const pool = new pg.Pool({ connectionString: url, max: 5 });

export async function resetDb() {
  await migrate(pool);
  await pool.query('truncate items, devices, meta restart identity cascade');
  await pool.query('alter sequence item_seq restart');
}

type Mode = 'SYNC' | 'SEND_ONLY' | 'RECEIVE_ONLY' | 'DISABLED';

export async function startHub(over: Partial<HubOptions> = {}) {
  await resetDb();
  const hub = createHub({
    items: new PgItemStore(pool),
    devices: new PgDeviceStore(pool),
    hubId: 'test-hub',
    hubName: 'Test Hub',
    retention: false,
    addresses: () => ['192.168.1.20'],
    ...over,
  });
  const port = await hub.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  async function api(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  }

  async function pairDevice(name: string, mode: Mode = 'SYNC', platform = 'windows') {
    const p = await api('POST', '/v1/admin/pairing');
    const r = await api('POST', '/v1/pair', { body: { name, platform, code: p.json.code } });
    if (r.status !== 200) throw new Error(`pairing failed: ${r.text}`);
    if (mode !== 'SYNC') await api('PATCH', `/v1/admin/devices/${r.json.deviceId}`, { body: { mode } });
    return { id: r.json.deviceId as string, token: r.json.deviceToken as string, name };
  }

  const copy = (d: { token: string }, content: string) => api('POST', '/v1/items', { token: d.token, body: { content } });

  return { hub, port, base, api, pairDevice, copy, close: () => hub.close() };
}

export async function waitUntil<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 2500): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('timed out');
}

export function openWs(port: number, token: string) {
  const events: any[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?token=${token}`);
  const opened = new Promise<boolean>((res) => {
    ws.onopen = () => res(true);
    ws.onerror = () => res(false);
    ws.onclose = () => res(false);
  });
  const closed = new Promise<void>((res) => ws.addEventListener('close', () => res()));
  ws.onmessage = (e) => events.push(JSON.parse(String(e.data)));
  return { ws, events, opened, closed, waitFor: (pred: (e: any) => boolean) => waitUntil(() => events.find(pred)) };
}
