import { DEFAULT_PORT } from '@cliphub/protocol';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import Bonjour from 'bonjour-service';
import pg from 'pg';
import { getOrCreateMeta, migrate, waitForDb } from './db.js';
import { positiveInt } from './settings.js';
import { createHub, DEFAULT_RETENTION } from './hub.js';
import { lanAddresses } from './net.js';
import { PgDeviceStore, PgItemStore } from './pgStore.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. Example: postgres://cliphub:password@localhost:5432/cliphub');
  process.exit(1);
}
const port = Number(process.env.PORT ?? DEFAULT_PORT);
const log = (m: string) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${m}`);

const pool = new pg.Pool({
  connectionString: url,
  max: 10,
  connectionTimeoutMillis: 5000, // never hang forever waiting for the database
  idleTimeoutMillis: 30_000,
  statement_timeout: 10_000,
});
// Without this listener, PostgreSQL restarting (an update, a reboot) would crash the hub: idle pooled
// connections emit 'error' and Node exits on an unhandled one. The pool reconnects by itself.
pool.on('error', (e) => log(`database connection lost: ${e.message} (will reconnect)`));
await waitForDb(pool, 15, 2000, log).catch((e) => {
  console.error(`${e.message}\nIs the PostgreSQL service running, and is DATABASE_URL right?`);
  process.exit(1);
});
const applied = await migrate(pool);
if (applied.length) log(`applied migrations: ${applied.join(', ')}`);

const hubId = await getOrCreateMeta(pool, 'hub_id', randomUUID);
const hubName = process.env.HUB_NAME ?? `Clip Hub (${os.hostname()})`;
const hub = createHub({
  items: new PgItemStore(pool),
  devices: new PgDeviceStore(pool),
  hubId,
  hubName,
  retention: {
    maxItems: positiveInt('MAX_ITEMS', process.env.MAX_ITEMS, DEFAULT_RETENTION.maxItems),
    days: positiveInt('RETENTION_DAYS', process.env.RETENTION_DAYS, DEFAULT_RETENTION.days),
  },
  logger: false,
});
await hub.listen(port, process.env.HOST ?? '0.0.0.0').catch((e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Is another Clip Hub running?` : e.message);
  process.exit(1);
});

const addresses = lanAddresses();
log(`${hubName} listening on port ${port}`);
addresses.forEach((a) => log(`  http://${a}:${port}`));
log(`Dashboard and phone QR code: open http://127.0.0.1:${port} on this computer`);
log('Pair another computer: npm run pair');

// Let clients find this hub on the network. Pairing still needs the code, and the hub's address
// should be given a fixed IP in the router.
let bonjour: Bonjour | undefined;
try {
  bonjour = new Bonjour();
  bonjour.publish({ name: hubName, type: 'cliphub', port, txt: { hub: hubId, v: '1' } });
} catch (e) {
  log(`mDNS advertising failed: ${(e as Error).message}`);
}

const stop = async () => {
  setTimeout(() => process.exit(1), 5000).unref(); // never hang on shutdown
  bonjour?.unpublishAll();
  bonjour?.destroy();
  await hub.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

// Anything unexpected: say so and exit, so the service supervisor restarts a clean process.
// All state is in PostgreSQL and clients catch up by seq, so a restart loses nothing.
for (const ev of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(ev, (e) => {
    console.error(`fatal (${ev}):`, e);
    process.exit(1);
  });
}
