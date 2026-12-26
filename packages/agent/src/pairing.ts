export interface PairTarget {
  host: string;
  port: number;
  token?: string;
  code?: string;
  hubName?: string;
}

/**
 * Accepts the link the hub prints (cliphub://pair?host=...&port=...&token=...), or "host[:port]" plus a 6-digit code.
 * Returns null when the input is not understood.
 */
export function parsePairTarget(args: string[]): PairTarget | null {
  const first = args[0];
  if (!first) return null;
  if (/^cliphub:\/\//i.test(first)) {
    try {
      const u = new URL(first);
      const host = u.searchParams.get('host');
      const token = u.searchParams.get('token');
      if (!host || !token) return null;
      return { host, port: Number(u.searchParams.get('port')) || 8765, token, hubName: u.searchParams.get('name') ?? undefined };
    } catch {
      return null;
    }
  }
  const [host, port] = first.split(':');
  const code = args[1];
  if (!host || !code || !/^\d{6}$/.test(code.replace(/\s/g, ''))) return null;
  return { host, port: Number(port) || 8765, code: code.replace(/\s/g, '') };
}
