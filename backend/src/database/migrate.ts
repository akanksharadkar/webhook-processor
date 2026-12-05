import { Pool } from 'pg';
import { SCHEMA } from './schema';

// Advisory lock so api + workers starting simultaneously don't race on CREATE TABLE.
export async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query(SCHEMA);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => undefined);
    client.release();
  }
}
