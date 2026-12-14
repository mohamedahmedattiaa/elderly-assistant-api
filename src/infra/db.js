import pg from 'pg';

export function createDbPool(connectionString = process.env.DATABASE_URL) {
  return new pg.Pool({ connectionString });
}

export const pool = createDbPool();

export function query(text, params, client = pool) {
  return client.query(text, params);
}

export async function withTransaction(fn, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
