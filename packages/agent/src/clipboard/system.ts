import type { ClipboardPort } from '../ports.js';
import { createWindowsClipboard, loadWin32Api, type TextIO } from './windows.js';

export type ClipboardMode = 'windows-fast' | 'polling';

/**
 * The clipboard of the computer this runs on.
 * Windows: change detection through the clipboard sequence number (cheap), text through clipboardy.
 * Anything else, or if that fails: text is read on a timer (works everywhere, costs more).
 */
export async function createSystemClipboard(log: (m: string) => void = () => {}): Promise<{ port: ClipboardPort; mode: ClipboardMode }> {
  const { default: clipboardy } = await import('clipboardy');
  const text: TextIO = { read: () => clipboardy.read(), write: (t) => clipboardy.write(t) };
  if (process.platform === 'win32') {
    try {
      return { port: createWindowsClipboard(await loadWin32Api(), text), mode: 'windows-fast' };
    } catch (e) {
      log(`fast clipboard change detection is not available (${(e as Error).message}), polling instead`);
    }
  }
  return {
    port: {
      async read() {
        try {
          return await clipboardy.read();
        } catch {
          return null; // empty, or not text
        }
      },
      write: text.write,
    },
    mode: 'polling',
  };
}
