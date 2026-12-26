import type { ClipboardPort } from '../ports.js';

/** The two Win32 calls the agent needs. Injected, so the logic is testable without Windows. */
export interface Win32Api {
  /** GetClipboardSequenceNumber: increases every time the clipboard changes. One cheap in-process call. */
  sequenceNumber(): number;
  /** IsClipboardFormatAvailable for a named (registered) clipboard format. */
  formatAvailable(name: string): boolean;
}

export interface TextIO {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}

/**
 * Password managers set this format to say "do not record this clipboard content", and Windows' own
 * clipboard history honours it. A clip carrying it is never shared.
 */
export const SENSITIVE_FORMATS = ['ExcludeClipboardContentFromMonitorProcessing'];

export function createWindowsClipboard(api: Win32Api, text: TextIO): ClipboardPort {
  return {
    read: () => text.read(),
    write: (t) => text.write(t),
    changeToken: () => api.sequenceNumber(),
    isSensitive: () => SENSITIVE_FORMATS.some((f) => api.formatAvailable(f)),
  };
}

/**
 * The real bindings, through koffi (prebuilt, no compiler needed). Throws when this is not Windows, when koffi is
 * missing, or when the sequence number is unusable, so the caller can fall back to plain polling.
 */
export async function loadWin32Api(): Promise<Win32Api> {
  if (process.platform !== 'win32') throw new Error('not Windows');
  const koffi = (await import('koffi')).default;
  const user32 = koffi.load('user32.dll');
  const sequence = user32.func('__stdcall', 'GetClipboardSequenceNumber', 'uint', []);
  const register = user32.func('__stdcall', 'RegisterClipboardFormatW', 'uint', ['str16']);
  const available = user32.func('__stdcall', 'IsClipboardFormatAvailable', 'int', ['uint']);
  const ids = new Map<string, number>();
  const api: Win32Api = {
    sequenceNumber: () => Number(sequence()),
    formatAvailable(name) {
      let id = ids.get(name);
      if (id === undefined) {
        id = Number(register(name));
        ids.set(name, id);
      }
      return id !== 0 && Number(available(id)) !== 0;
    },
  };
  if (api.sequenceNumber() === 0) throw new Error('the clipboard sequence number is not available to this process'); // 0 means no access
  return api;
}
