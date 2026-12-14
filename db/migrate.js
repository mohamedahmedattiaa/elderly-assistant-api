import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, withTransaction } from '../src/infra/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

export async function runMigrations({ reset = false } = {}) {
  const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

  await withTransaction(async (client) => {
    if (reset) {
      await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    }

    for (const file of files) {
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query(sql);
      console.log(`[migrate] applied ${file}`);
    }
  });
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
