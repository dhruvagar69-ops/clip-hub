import assert from 'node:assert/strict';
import { test } from 'node:test';
import { positiveInt } from '../src/settings.js';

test('1: a limit must be a positive whole number, or unset', () => {
  assert.equal(positiveInt('MAX_ITEMS', undefined, 100), 100);
  assert.equal(positiveInt('MAX_ITEMS', '250', 100), 250);
  for (const bad of ['', ' ', '0', '-1', '1.5', 'abc']) assert.throws(() => positiveInt('MAX_ITEMS', bad, 100), /MAX_ITEMS/, JSON.stringify(bad));
});
