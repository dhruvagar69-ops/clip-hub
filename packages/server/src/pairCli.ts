import { AdminPairingResponseSchema, DEFAULT_PORT } from '@cliphub/protocol';

// Asks the running hub (on this computer) for a new pairing session and prints it.
const port = Number(process.env.PORT ?? DEFAULT_PORT);
try {
  const res = await fetch(`http://127.0.0.1:${port}/v1/admin/pairing`, { method: 'POST' });
  if (!res.ok) throw new Error(`hub answered ${res.status}`);
  const p = AdminPairingResponseSchema.parse(await res.json());
  console.log(`Pairing code: ${p.code.slice(0, 3)} ${p.code.slice(3)}   (valid until ${new Date(p.expiresAt).toLocaleTimeString()}, one use)`);
  console.log(`Hub addresses: ${p.addresses.map((a) => `${a}:${port}`).join(', ') || 'none found'}`);
  p.links.forEach((l) => console.log(`QR link: ${l}`));
} catch (e) {
  console.error(`Could not reach the hub on this computer: ${(e as Error).message}. Is it running (npm run dev)?`);
  process.exit(1);
}
