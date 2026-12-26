import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const importsOf = (src: string) => [...src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);

/** The layering rules from docs/architecture.md, enforced: logic modules know nothing about HTTP, WebSocket or SQL. */
const RULES: Record<string, string[]> = {
  '../src/history.ts': ['node:crypto', 'node:events', '@cliphub/protocol', './errors.js', './ports.js'],
  '../src/devices.ts': ['node:crypto', 'node:events', '@cliphub/protocol', './errors.js', './ports.js'],
  '../src/ports.ts': ['@cliphub/protocol'],
  '../src/errors.ts': [],
  '../../protocol/src/index.ts': ['zod'],
};

for (const [file, allowed] of Object.entries(RULES)) {
  test(`${file.split('/').pop()} depends only on ${allowed.join(', ') || 'nothing'}`, () => {
    const bad = importsOf(read(file)).filter((i) => !allowed.includes(i));
    assert.deepEqual(bad, [], `forbidden imports in ${file}`);
  });
}

test('the HTTP layer talks to storage through interfaces, never to PostgreSQL directly', () => {
  const hub = importsOf(read('../src/hub.ts'));
  assert.ok(!hub.includes('pg') && !hub.includes('./pgStore.js') && !hub.includes('./db.js'), hub.join(', '));
});

test('the PostgreSQL adapter is only reached from the entry point and the migration code', () => {
  for (const f of ['history.ts', 'devices.ts', 'hub.ts', 'net.ts']) {
    assert.ok(!importsOf(read(`../src/${f}`)).includes('./pgStore.js'), `${f} must not import pgStore`);
  }
});
