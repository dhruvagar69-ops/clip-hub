import { createHub } from '../../server/src/hub.js';
import { PgDeviceStore, PgItemStore } from '../../server/src/pgStore.js';
import { pool, startHub, waitUntil } from '../../server/test/helpers.js';
import { MemoryClipboard } from '../src/clipboard/memory.js';
import { ClientEngine, type EngineOptions } from '../src/engine.js';

export { pool, startHub, waitUntil };
export type Hub = Awaited<ReturnType<typeof startHub>>;

/** Fast timings so reconnect and watchdog behaviour can be tested in milliseconds. */
export const FAST: Partial<EngineOptions> = { pollMs: 15, silenceMs: 400, backoffMs: [40, 80], jitter: 0, stableMs: 60_000, modePollMs: 80, applyFreshMs: 60_000 };

export interface Agent {
  id: string;
  name: string;
  clip: MemoryClipboard;
  engine: ClientEngine;
  logs: string[];
}

export function agentFactory(hub: Pick<Hub, 'pairDevice' | 'port'>, opts: { autoApply?: boolean } = {}) {
  const agents: Agent[] = [];
  async function make(
    name: string,
    o: { mode?: 'SYNC' | 'SEND_ONLY' | 'RECEIVE_ONLY'; initial?: string; autoApply?: boolean; port?: number; engine?: Partial<EngineOptions>; waitOnline?: boolean } = {},
  ): Promise<Agent> {
    const dev = await hub.pairDevice(name, o.mode ?? 'SYNC');
    const clip = new MemoryClipboard(o.initial ?? '', true);
    const engine = new ClientEngine(
      { host: '127.0.0.1', port: o.port ?? hub.port, deviceToken: dev.token, deviceId: dev.id, hubId: 'test-hub', autoApply: o.autoApply ?? opts.autoApply ?? true },
      { clipboard: clip, ...FAST, ...o.engine },
    );
    const logs: string[] = [];
    engine.on('log', (m) => logs.push(m));
    const agent = { id: dev.id, name, clip, engine, logs };
    agents.push(agent);
    await engine.start();
    if (o.waitOnline !== false) await waitUntil(() => engine.state === 'online');
    return agent;
  }
  return { make, agents, stopAll: () => Promise.all(agents.map((a) => a.engine.stop())) };
}

export const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

/** Restarts the hub's HTTP server on the same port with the same database: what a crash and restart looks like to clients. */
export async function restartHubOn(port: number, over: Partial<Parameters<typeof createHub>[0]> = {}) {
  const hub = createHub({
    items: new PgItemStore(pool),
    devices: new PgDeviceStore(pool),
    hubId: 'test-hub',
    hubName: 'Test Hub',
    retention: false,
    addresses: () => ['192.168.1.20'],
    ...over,
  });
  await hub.listen(port, '127.0.0.1');
  return hub;
}
