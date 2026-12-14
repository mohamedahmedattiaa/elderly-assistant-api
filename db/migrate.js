import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, withTransaction } from '../src/infra/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

export async function runMigrations({ reset = false, dbPool = pool } = {}) {
  const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

  await withTransaction(async (client) => {
    if (reset) {
      await client.query(
        'DROP SCHEMA IF EXISTS _meta CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
      );
    }

    await client.query('CREATE SCHEMA IF NOT EXISTS _meta;');
    await client.query(`
      CREATE TABLE IF NOT EXISTS _meta.schema_migrations (
        filename   TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const { rows } = await client.query('SELECT filename FROM _meta.schema_migrations');
    const applied = new Set(rows.map((r) => r.filename));

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`[migrate] skipped ${file}`);
        continue;
      }

      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO _meta.schema_migrations (filename) VALUES ($1)', [file]);
      console.log(`[migrate] applied ${file}`);
    }
  }, dbPool);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const reset = process.argv.includes('--reset');
  try {
    await runMigrations({ reset });
    console.log('[migrate] done');
  } finally {
    await pool.end();
  }
}
