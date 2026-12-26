import fs from 'node:fs';
import pg from 'pg';

const MIGRATIONS_DIR = new URL('./migrations/', import.meta.url);

const MIGRATION_LOCK = 727_274; // arbitrary constant shared by every hub process

/** Applies migrations/*.sql in order, each in its own transaction. Safe to run on every start, even concurrently. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK]); // others wait here, then find nothing left to do
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name));
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      try {
        await client.query('begin');
        await client.query(fs.readFileSync(new URL(file, MIGRATIONS_DIR), 'utf8'));
        await client.query('insert into schema_migrations (name) values ($1)', [file]);
        await client.query('commit');
        applied.push(file);
      } catch (e) {
        await client.query('rollback');
        throw new Error(`migration ${file} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => {});
    client.release();
  }
  return applied;
}

export async function getOrCreateMeta(pool: pg.Pool, key: string, make: () => string): Promise<string> {
  const value = make();
  const r = await pool.query<{ value: string }>(
    `insert into meta (key, value) values ($1, $2)
     on conflict (key) do update set value = meta.value returning value`,
    [key, value],
  );
  return r.rows[0]!.value;
}

/** Waits for PostgreSQL to accept connections, so the hub can start before the database service is ready. */
export async function waitForDb(pool: pg.Pool, tries = 15, delayMs = 2000, log: (m: string) => void = () => {}): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await pool.query('select 1');
      return;
    } catch (e) {
      if (i >= tries) throw new Error(`cannot reach PostgreSQL: ${(e as Error).message}`);
      log(`PostgreSQL not ready (${(e as Error).message}), retrying...`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}
