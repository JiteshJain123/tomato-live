import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.poolSize,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 15_000,
});
// A dropped idle connection must not crash the process; the pool replaces it.
pool.on('error', (err) => console.error('postgres pool error', err.message));

export const query = (text, params) => pool.query(text, params);

/** Run fn inside a transaction. Commits if it returns, rolls back if it throws. */
export async function tx(fn) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}

export async function migrate() {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  // The advisory lock stops two instances from creating tables at the same time.
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727001)');
    await c.query(sql);
  });
}
