import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from '../config.js';

pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.dbPool });
pool.on('error', (err) => console.error('idle postgres client error', err.message));

export type Db = pg.Pool | pg.PoolClient;

/**
 * Runs fn in a READ COMMITTED transaction. Every transaction takes locks in the
 * order orders -> offers -> riders; the retry covers the rare rider-vs-rider deadlock.
 */
export async function withTx<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch((e: Error) => { broken = e; });
      const code = (err as { code?: string }).code;
      if ((code !== '40P01' && code !== '40001') || attempt >= 5) throw err;
    } finally {
      client.release(broken);
    }
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}

export async function migrate(): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await withTx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727001)');
    await tx.query(sql);
  });
}
