import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSystemClipboard } from '../src/clipboard/system.js';
import { createWindowsClipboard, loadWin32Api, SENSITIVE_FORMATS } from '../src/clipboard/windows.js';
import { acquireLock } from '../src/lock.js';
import { parsePairTarget } from '../src/pairing.js';

test('windows clipboard: the change token is the sequence number, and secret formats mark a clip sensitive', async () => {
  let seq = 41;
  const formats = new Set<string>();
  const written: string[] = [];
  const cb = createWindowsClipboard(
    { sequenceNumber: () => seq, formatAvailable: (n) => formats.has(n) },
    { read: async () => 'text', write: async (t) => void written.push(t) },
  );
  assert.equal(cb.changeToken!(), 41);
  seq++;
  assert.equal(cb.changeToken!(), 42);
  assert.equal(cb.isSensitive!(), false);
  formats.add(SENSITIVE_FORMATS[0]!); // a password manager put its marker on the clipboard
  assert.equal(cb.isSensitive!(), true);
  assert.equal(await cb.read(), 'text');
  await cb.write('hello');
  assert.deepEqual(written, ['hello']);
  assert.ok(SENSITIVE_FORMATS.includes('ExcludeClipboardContentFromMonitorProcessing'));
});

test('the Win32 bindings refuse to load anywhere but Windows, so the caller falls back to polling', async () => {
  if (process.platform === 'win32') return; // on Windows this is exercised by `doctor`
  await assert.rejects(loadWin32Api(), /not Windows/);
  const { mode } = await createSystemClipboard();
  assert.equal(mode, 'polling');
});

test('the native bindings library loads, and the declaration style and type names the Windows adapter uses are valid', async () => {
  const koffi = (await import('koffi')).default;
  assert.equal(typeof koffi.load, 'function');
  // Same type names as the user32 declarations: 'uint', 'int', 'str16' (a UTF-16 string argument).
  assert.equal(koffi.sizeof('uint'), 4);
  assert.equal(koffi.sizeof('int'), 4);
  assert.equal(koffi.sizeof('str16'), process.arch.includes('64') ? 8 : 4);
  if (process.platform === 'linux') {
    // Same `lib.func(name, returnType, [argTypes])` shape, exercised for real against libc.
    const libc = koffi.load('libc.so.6');
    assert.equal(libc.func('getpid', 'int', [])(), process.pid);
    assert.equal(typeof libc.func('getuid', 'uint', [])(), 'number');
    assert.equal(Number(libc.func('strlen', 'size_t', ['str'])('héllo')), 6); // UTF-8 bytes
  }
});

test('single instance: a second agent is refused, a leftover lock from a dead process is taken over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphub-lock-'));
  const first = acquireLock(dir, process.pid);
  assert.equal(first.ok, true);
  const second = acquireLock(dir, 999_999_999); // someone else, while we are alive
  assert.deepEqual(second, { ok: false, heldBy: process.pid });
  if (first.ok) first.release();
  assert.equal(fs.existsSync(path.join(dir, 'agent.lock')), false);
  fs.writeFileSync(path.join(dir, 'agent.lock'), '999999999'); // a crash left this behind: that process does not exist
  const takeover = acquireLock(dir, process.pid);
  assert.equal(takeover.ok, true);
  fs.rmSync(dir, { recursive: true });
});

test('pairing input: the hub link, or address plus code', () => {
  assert.deepEqual(parsePairTarget(['cliphub://pair?host=192.168.1.20&port=8765&token=abcdef0123456789&hub=h&name=My%20laptop']), {
    host: '192.168.1.20',
    port: 8765,
    token: 'abcdef0123456789',
    hubName: "My laptop",
  });
  assert.deepEqual(parsePairTarget(['192.168.1.20:9000', '123 456']), { host: '192.168.1.20', port: 9000, code: '123456' });
  assert.deepEqual(parsePairTarget(['192.168.1.20', '123456']), { host: '192.168.1.20', port: 8765, code: '123456' });
  assert.equal(parsePairTarget([]), null);
  assert.equal(parsePairTarget(['192.168.1.20']), null);
  assert.equal(parsePairTarget(['192.168.1.20', '12345']), null);
  assert.equal(parsePairTarget(['cliphub://pair?host=192.168.1.20']), null); // no token
});

test('the tray library can be imported (it is only started on a real desktop)', async () => {
  const mod: any = await import('systray2');
  const SysTray = mod.default?.default ?? mod.default ?? mod;
  assert.equal(typeof SysTray, 'function');
  assert.ok(SysTray.separator);
});

test('the tray icons exist and have the right file signatures', () => {
  const ico = fs.readFileSync(new URL('../assets/icon.ico', import.meta.url));
  assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0]);
  const png = fs.readFileSync(new URL('../assets/icon.png', import.meta.url));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
});
