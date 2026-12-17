import pg from 'pg';

const DEFAULT_POOL_CONFIG = Object.freeze({
  max: 20,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
});

export function shouldUseSsl(url, envSource = process.env) {
  if (envSource.DATABASE_SSL === 'false') {
    return false;
  }
  if (envSource.DATABASE_SSL === 'true') {
    return true;
  }
  if (typeof url !== 'string' || !url) {
    return false;
  }
  return (
    url.includes('sslmode=require') || url.includes('.supabase.co') || url.includes('.supabase.com')
  );
}

export function createDbPool(connectionString = process.env.DATABASE_URL, options = {}) {
  const sslOption =
    options.ssl !== undefined
      ? options.ssl
      : shouldUseSsl(connectionString)
        ? { rejectUnauthorized: false }
        : undefined;

  const dbPool = new pg.Pool({
    ...DEFAULT_POOL_CONFIG,
    ...options,
    ...(sslOption ? { ssl: sslOption } : {}),
    connectionString,
  });

  dbPool.on('error', (err) => {
    console.error('[db] unexpected idle client error:', err);
  });

  return dbPool;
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
