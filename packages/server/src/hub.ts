import {
  CreateItemRequestSchema,
  ListQuerySchema,
  ModeSchema,
  PairRequestSchema,
  HEARTBEAT_MS,
  MAX_CONTENT_BYTES,
  PROTOCOL_VERSION,
  UpdateItemRequestSchema,
  errorBody,
  modeCaps,
  type DeviceInfo,
  type ServerEvent,
} from '@cliphub/protocol';
import Fastify, { type FastifyRequest } from 'fastify';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { z, ZodError } from 'zod';
import { DeviceManager } from './devices.js';
import { HubError } from './errors.js';
import { HistoryManager } from './history.js';
import { isAllowedHost, isLanAddress, isLoopback, lanAddresses } from './net.js';
import type { Device, DeviceStore, ItemStore } from './ports.js';

declare module 'fastify' {
  interface FastifyRequest {
    device?: Device;
  }
}

export interface HubOptions {
  items: ItemStore;
  devices: DeviceStore;
  hubId: string;
  hubName: string;
  /** Retention: unpinned items beyond maxItems, or unused for days, are deleted. false turns it off. */
  retention?: { maxItems: number; days: number; everyMs?: number } | false;
  addresses?: () => string[];
  logger?: boolean;
  /** How often connected clients get a heartbeat. */
  heartbeatMs?: number;
  /** A device opening more sockets than this closes its oldest one (an old socket may be half dead after a Wi-Fi switch). */
  maxSocketsPerDevice?: number;
}

interface Sock {
  ws: WebSocket;
  device: Device;
  alive: boolean;
  connectedAt: number;
}

/** Errors that mean "PostgreSQL is not reachable right now", as opposed to a bug. */
const DB_DOWN_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', '57P01', '57P02', '57P03', '53300']);
export function isDbUnavailable(err: any): boolean {
  const msg = String(err?.message ?? '');
  return (
    DB_DOWN_CODES.has(err?.code) ||
    (typeof err?.code === 'string' && err.code.startsWith('08')) || // connection exception class
    /Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(msg)
  );
}

/** Default history limits: at most 100 unpinned items, and nothing unused for more than 15 days. */
export const DEFAULT_RETENTION: { maxItems: number; days: number; everyMs?: number } = { maxItems: 100, days: 15 };

const idParam = z.object({ id: z.string().uuid() });
const STATUS_TEXT: Record<number, string> = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 500: 'Internal Server Error' };

/**
 * The hub: HTTP API and WebSocket on top of the history manager and device manager.
 * It never touches an operating-system clipboard. That is the clients' job.
 */
export function createHub(opts: HubOptions) {
  const history = new HistoryManager(opts.items);
  const devices = new DeviceManager(opts.devices);
  const app = Fastify({ bodyLimit: 512 * 1024, logger: opts.logger ?? false });
  const socks = new Set<Sock>();
  const timers: NodeJS.Timeout[] = [];
  let port = 0;

  // ---------- plumbing ----------
  app.addHook('onRequest', async (req) => {
    if (!isLanAddress(req.ip)) throw new HubError(403, 'lan_only', 'Clip Hub only answers on the local network');
    if (!isAllowedHost(req.headers.host)) throw new HubError(403, 'bad_host', 'open Clip Hub by its IP address');
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HubError) return reply.status(err.status).send(errorBody(err.code, err.message));
    if (err instanceof ZodError) {
      return reply.status(400).send(errorBody('invalid_request', err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')));
    }
    if (isDbUnavailable(err)) {
      // The hub stays up and keeps its sockets; clients retry. Nothing is lost because nothing was committed.
      return reply.header('retry-after', '5').status(503).send(errorBody('db_unavailable', 'the database is not reachable right now, try again shortly'));
    }
    if (typeof err.statusCode === 'number' && err.statusCode < 500) {
      return reply.status(err.statusCode).send(errorBody(String(err.code ?? 'bad_request'), err.message));
    }
    req.log.error(err);
    return reply.status(500).send(errorBody('internal', 'internal error'));
  });

  const bearer = (req: FastifyRequest) => {
    const h = req.headers.authorization;
    return h && /^bearer /i.test(h) ? h.slice(7).trim() : undefined;
  };

  /** Route guard: valid device token, and a mode that allows the action. */
  const auth = (need?: 'send' | 'receive') => async (req: FastifyRequest) => {
    const device = await devices.authenticate(bearer(req));
    if (!device) throw new HubError(401, 'unauthorized', 'pair this device first');
    const caps = modeCaps(device.mode);
    if (need === 'send' && !caps.canSend) throw new HubError(403, 'mode_forbids_send', `sending is off for ${device.name}`);
    if (need === 'receive' && !caps.canReceive) throw new HubError(403, 'mode_forbids_receive', `receiving is off for ${device.name}`);
    req.device = device;
  };

  /** Pairing codes, device management and the dashboard are for the laptop's owner only. */
  const localOnly = async (req: FastifyRequest) => {
    const origin = req.headers.origin;
    const loopbackName = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? '');
    // Also refuse other web pages open in the owner's browser: their Origin differs from the hub's own.
    if (!isLoopback(req.ip) || !loopbackName || (origin && origin !== `http://${req.headers.host}`)) {
      throw new HubError(403, 'local_only', 'this endpoint is only available on the hub computer');
    }
  };

  const actor = (req: FastifyRequest) => ({ id: req.device!.id, name: req.device!.name });
  const deviceInfo = (d: Device): DeviceInfo => ({ ...d, online: [...socks].some((s) => s.device.id === d.id) });

  // ---------- web page (phones use it, and it is the laptop's dashboard) ----------
  for (const [route, file, type] of [
    ['/', 'index.html', 'text/html'],
    ['/app.js', 'app.js', 'text/javascript'],
    ['/style.css', 'style.css', 'text/css'],
  ] as const) {
    const body = fs.readFileSync(new URL(`./web/${file}`, import.meta.url), 'utf8');
    app.get(route, async (req, reply) =>
      reply
        .type(`${type}; charset=utf-8`)
        .header(
          'content-security-policy',
          `default-src 'self'; img-src 'self' data:; connect-src 'self' ws://${req.headers.host}; base-uri 'none'; frame-ancestors 'none'`,
        )
        .header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'no-referrer')
        .header('cache-control', 'no-cache')
        .send(body),
    );
  }

  // ---------- routes ----------
  app.get('/health', async () => ({ ok: true, app: 'cliphub', protocol: PROTOCOL_VERSION, hubId: opts.hubId }));

  // Liveness is /health (the process answers). Readiness also checks the database, for supervisors and the dashboard.
  app.get('/health/ready', async (_req, reply) => {
    try {
      await history.latestSeq();
      return { ok: true, db: true };
    } catch {
      return reply.status(503).send({ ok: false, db: false });
    }
  });

  app.post('/v1/pair', async (req) => {
    const body = PairRequestSchema.parse(req.body);
    const { device, deviceToken } = await devices.pair(body);
    return { protocol: PROTOCOL_VERSION, hubId: opts.hubId, hubName: opts.hubName, deviceId: device.id, deviceToken, mode: device.mode };
  });

  app.get('/v1/me', { preHandler: auth() }, async (req) => deviceInfo(req.device!));

  // Any paired device can remove itself, whatever its mode. Its token stops working and its sockets close at once.
  app.delete('/v1/me', { preHandler: auth() }, async (req, reply) => {
    await devices.revoke(req.device!.id);
    return reply.status(204).send();
  });

  app.get('/v1/items', { preHandler: auth('receive') }, async (req) => ({
    items: await history.list(ListQuerySchema.parse(req.query)),
    seq: await history.latestSeq(),
  }));

  // JSON escaping can turn one byte of text into six, so the body may be far larger than the 500 KB text limit.
  app.post('/v1/items', { preHandler: auth('send'), bodyLimit: 6 * MAX_CONTENT_BYTES + 1024 }, async (req) => {
    const { content, queuedMs } = CreateItemRequestSchema.parse(req.body);
    return history.add(actor(req), content, queuedMs);
  });

  app.post('/v1/items/:id/use', { preHandler: auth('send') }, async (req) => ({
    item: await history.use(idParam.parse(req.params).id),
    status: 'bumped',
  }));

  app.patch('/v1/items/:id', { preHandler: auth('send') }, async (req) => ({
    item: await history.setPinned(idParam.parse(req.params).id, UpdateItemRequestSchema.parse(req.body).pinned),
  }));

  app.post('/v1/items/delete', { preHandler: auth('send') }, async (req) => {
    // Checked by hand, not with a zod array schema: the zod version in use has an advisory about array checks.
    const ids = (req.body as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200) throw new HubError(400, 'invalid_request', 'ids: send 1 to 200 item ids');
    return { deleted: await history.removeMany(ids.map((id) => idParam.parse({ id }).id)) };
  });

  app.delete('/v1/items/:id', { preHandler: auth('send') }, async (req, reply) => {
    await history.remove(idParam.parse(req.params).id);
    return reply.status(204).send();
  });

  app.delete('/v1/items', { preHandler: auth('send') }, async (req) => {
    const { includePinned } = z.object({ includePinned: z.enum(['true', 'false']).default('false') }).parse(req.query);
    return { deleted: await history.clear(includePinned === 'true') };
  });

  // ---------- admin (hub computer only) ----------
  app.post('/v1/admin/pairing', { preHandler: localOnly }, async () => {
    const s = devices.createPairing();
    const addresses = (opts.addresses ?? lanAddresses)();
    const q = (host: string) =>
      `cliphub://pair?host=${host}&port=${port}&token=${s.token}&hub=${opts.hubId}&name=${encodeURIComponent(opts.hubName)}`;
    const webLinks = addresses.map((host) => `http://${host}:${port}/#pair=${s.token}`);
    const qr = await Promise.all(webLinks.map((link) => QRCode.toDataURL(link, { margin: 2, width: 480 })));
    return { code: s.code, token: s.token, expiresAt: s.expiresAt, addresses, links: addresses.map(q), webLinks, qr };
  });

  app.get('/v1/admin/devices', { preHandler: localOnly }, async () => ({ devices: (await devices.list()).map(deviceInfo) }));

  app.patch('/v1/admin/devices/:id', { preHandler: localOnly }, async (req) => {
    const mode = z.object({ mode: ModeSchema }).parse(req.body).mode;
    return deviceInfo(await devices.setMode(idParam.parse(req.params).id, mode));
  });

  app.delete('/v1/admin/devices/:id', { preHandler: localOnly }, async (req, reply) => {
    await devices.revoke(idParam.parse(req.params).id);
    return reply.status(204).send();
  });

  // ---------- WebSocket ----------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 }); // clients send nothing the hub reads

  const reject = (socket: Duplex, status: number) => {
    socket.write(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };

  app.server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      const url = new URL(req.url ?? '/', 'http://hub');
      if (url.pathname !== '/v1/ws') return reject(socket, 404);
      if (!isLanAddress(req.socket.remoteAddress) || !isAllowedHost(req.headers.host)) return reject(socket, 403);
      // Browsers cannot set headers on a WebSocket, so the token travels in the query string.
      const device = await devices.authenticate(url.searchParams.get('token'));
      if (!device) return reject(socket, 401);
      if (!modeCaps(device.mode).canReceive) return reject(socket, 403);
      wss.handleUpgrade(req, socket, head, (ws) => attach(ws, device));
    } catch {
      reject(socket, 500);
    }
  });

  async function attach(ws: WebSocket, device: Device) {
    const sock: Sock = { ws, device, alive: true, connectedAt: Date.now() };
    const mine = [...socks].filter((x) => x.device.id === device.id).sort((a, b) => a.connectedAt - b.connectedAt);
    while (mine.length >= maxSocketsPerDevice) mine.shift()!.ws.close(4000, 'replaced by a newer connection');
    socks.add(sock);
    ws.on('pong', () => (sock.alive = true));
    ws.on('close', () => socks.delete(sock));
    ws.on('error', () => socks.delete(sock));
    const hello: ServerEvent = { type: 'hello', hubId: opts.hubId, seq: await history.latestSeq().catch(() => lastSeq) };
    ws.send(JSON.stringify(hello));
  }

  const maxSocketsPerDevice = opts.maxSocketsPerDevice ?? 3;
  let lastSeq = 0;

  history.on('event', (event: ServerEvent) => {
    if (event.type === 'item') lastSeq = Math.max(lastSeq, event.item.seq);
    const msg = JSON.stringify(event);
    for (const s of socks) if (s.ws.readyState === WebSocket.OPEN && modeCaps(s.device.mode).canReceive) s.ws.send(msg);
  });

  // A mode change or a revoke takes effect on open sockets at once.
  devices.on('changed', (c: { id: string; mode?: Device['mode']; revoked?: boolean }) => {
    for (const s of [...socks]) {
      if (s.device.id !== c.id) continue;
      if (c.mode) s.device = { ...s.device, mode: c.mode };
      if (c.revoked) s.ws.close(1008, 'revoked');
      else if (!modeCaps(s.device.mode).canReceive) s.ws.close(1008, 'receiving disabled');
    }
  });

  timers.push(
    setInterval(() => {
      for (const s of socks) {
        if (!s.alive) {
          s.ws.terminate();
          socks.delete(s);
        } else {
          s.alive = false;
          s.ws.ping();
        }
      }
    }, 20_000).unref(),
  );

  // Heartbeats let a client tell "quiet" from "dead" (the WebSocket library hides protocol pings from clients),
  // and carry the newest seq so a client that missed an event notices and catches up.
  timers.push(
    setInterval(async () => {
      lastSeq = Math.max(lastSeq, await history.latestSeq().catch(() => lastSeq));
      const msg = JSON.stringify({ type: 'heartbeat', seq: lastSeq } satisfies ServerEvent);
      for (const s of socks) if (s.ws.readyState === WebSocket.OPEN) s.ws.send(msg);
    }, opts.heartbeatMs ?? HEARTBEAT_MS).unref(),
  );

  const retention = opts.retention === undefined ? DEFAULT_RETENTION : opts.retention;
  const runPrune = () => retention && history.prune(retention.maxItems, retention.days).catch(() => {});
  if (retention) timers.push(setInterval(runPrune, retention.everyMs ?? 3_600_000).unref()); // catches the 15-day rule

  // The item limit is enforced right after a new item arrives (batched, so a burst of copies prunes once),
  // so the history never sits at 101 items until the next hourly run.
  let pruneSoon: NodeJS.Timeout | undefined;
  history.on('event', (ev: ServerEvent) => {
    if (!retention || pruneSoon || ev.type !== 'item' || ev.status !== 'created') return;
    pruneSoon = setTimeout(() => {
      pruneSoon = undefined;
      void runPrune();
    }, 300);
    pruneSoon.unref();
  });

  return {
    app,
    history,
    devices,
    async listen(listenPort: number, host = '0.0.0.0') {
      await app.listen({ port: listenPort, host });
      port = (app.server.address() as { port: number }).port;
      lastSeq = await history.latestSeq().catch(() => 0);
      void runPrune();
      return port;
    },
    async close() {
      timers.forEach(clearInterval);
      clearTimeout(pruneSoon);
      for (const s of socks) s.ws.close(1001, 'hub stopping'); // clients see a normal close and reconnect
      await new Promise((r) => setTimeout(r, 100)); // let the close frames out
      for (const s of socks) s.ws.terminate();
      wss.close();
      await app.close();
    },
  };
}
