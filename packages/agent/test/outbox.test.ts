import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig, saveConfig, type AgentConfig } from '../src/config.js';
import { Outbox } from '../src/outbox.js';
import { byteLength, normalize, sameClip, toNative } from '../src/text.js';

test('outbox keeps order, is bounded, and merges the same text', () => {
  const o = new Outbox(3);
  ['a', 'b', 'c', 'd'].forEach((t) => o.push(t));
  assert.equal(o.size, 3);
  assert.equal(o.peek()?.content, 'b'); // the oldest was dropped
  o.push('c'); // same text again: one entry, moved to the back
  assert.equal(o.size, 3);
  assert.deepEqual([o.shift()?.content, o.shift()?.content, o.shift()?.content], ['b', 'd', 'c']);
  assert.equal(o.peek(), undefined);
});

test('outbox drops entries older than its time limit', () => {
  let now = 1_000;
  const o = new Outbox(20, 60_000, () => now);
  o.push('old');
  now += 30_000;
  o.push('newer');
  now += 40_000; // "old" is now 70 s old, "newer" 40 s
  assert.equal(o.size, 1);
  assert.equal(o.peek()?.content, 'newer');
});

test('text helpers', () => {
  assert.equal(normalize('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(toNative('a\nb', 'win32'), 'a\r\nb');
  assert.equal(toNative('a\nb', 'linux'), 'a\nb');
  assert.equal(sameClip('abc\n', 'abc'), true);
  assert.equal(sameClip('abc', 'abd'), false);
  assert.equal(byteLength('नमस्ते'), 18);
});

test('config is saved atomically, replaced cleanly, and readable only by its owner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphub-agent-'));
  const cfg: AgentConfig = { host: '192.168.1.20', port: 8765, hubId: 'h', hubName: 'Hub', deviceId: 'd', deviceToken: 'secret', deviceName: 'PC', autoApply: true };
  saveConfig(cfg, dir);
  saveConfig({ ...cfg, autoApply: false }, dir); // overwriting must work (it is the Windows rename pitfall)
  assert.equal(loadConfig(dir)?.autoApply, false);
  assert.equal(loadConfig(dir)?.deviceToken, 'secret');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'agent.json')).mode & 0o777, 0o600);
  assert.equal(loadConfig(path.join(dir, 'nope')), null);
  fs.rmSync(dir, { recursive: true });
});
