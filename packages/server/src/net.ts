import { isIP } from 'node:net';
import os from 'node:os';

/** Strips the ::ffff: prefix Node adds to IPv4 addresses on dual-stack sockets. */
const unmap = (ip: string) => (ip.toLowerCase().startsWith('::ffff:') ? ip.slice(7) : ip);

export function isLoopback(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const a = unmap(ip);
  return a === '::1' || /^127\./.test(a);
}

/** Private, loopback and link-local addresses only: the hub refuses anything routed from the internet. */
export function isLanAddress(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const a = unmap(ip).toLowerCase();
  if (isLoopback(a)) return true;
  const v4 = a.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  return /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a); // unique-local fc00::/7, link-local fe80::/10
}

/** Virtual adapters (WSL, Hyper-V, VirtualBox, VPNs) have private addresses that a phone cannot reach. */
const VIRTUAL = /vethernet|virtualbox|vmware|wsl|hyper-v|loopback|docker|tailscale|zerotier/i;
const rank = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);

/** The laptop's private IPv4 addresses for the pairing QR code, the most likely Wi-Fi one first. */
export function lanAddresses(interfaces = os.networkInterfaces()): string[] {
  return Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, list]) => list ?? [])
    .filter((i) => i.family === 'IPv4' && !i.internal && isLanAddress(i.address))
    .map((i) => i.address)
    .sort((a, b) => rank(a) - rank(b));
}

/**
 * A website can point its own domain name at this computer ("DNS rebinding") and then talk to the hub from the
 * owner's browser. Such requests carry that domain in Host, so only IP addresses and this computer's names are accepted.
 */
export function isAllowedHost(header: string | undefined): boolean {
  if (!header) return false;
  const h = header.toLowerCase();
  const host = h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.split(':')[0]!;
  const me = os.hostname().toLowerCase();
  return host === 'localhost' || host === me || host === `${me}.local` || isIP(host) !== 0;
}
