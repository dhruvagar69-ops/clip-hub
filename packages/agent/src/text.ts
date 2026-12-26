// Windows clipboards use CRLF, the hub and Android use LF. The hub de-duplicates by exact text,
// so every device normalises before sending and converts back when writing to a Windows clipboard.
export const normalize = (s: string) => s.replace(/\r\n?/g, '\n');
export const toNative = (s: string, platform: string = process.platform) => (platform === 'win32' ? s.replace(/\n/g, '\r\n') : s);
export const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');
/** Some clipboard tools add or drop a trailing newline when reading back, so ignore that when comparing. */
export const sameClip = (a: string, b: string) => a.replace(/\n+$/, '') === b.replace(/\n+$/, '');
