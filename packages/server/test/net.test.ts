import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLanAddress, isLoopback } from '../src/net.js';

test('private, loopback and link-local addresses are LAN; public ones are not', () => {
  for (const ip of ['192.168.1.20', '10.0.0.5', '172.16.0.1', '172.31.255.1', '127.0.0.1', '::1', '::ffff:192.168.1.5', 'fe80::1', 'fd12:3456::1', '169.254.1.1']) {
    assert.equal(isLanAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '100.64.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '', undefined]) {
    assert.equal(isLanAddress(ip), false, String(ip));
  }
});

test('loopback detection', () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('192.168.1.20'), false);
});
