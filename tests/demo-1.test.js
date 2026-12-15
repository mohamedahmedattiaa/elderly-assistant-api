import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createApp } from '../src/app.js';
import { withTransaction } from '../src/infra/db.js';
import { keys } from '../src/infra/redis.js';
import { parseEnv } from '../src/config/env.js';
import {
  normalizePhoneMiddleware,
  normalizePhoneToE164,
  toWesternDigits,
} from '../src/middleware/normalize-phone.js';
import { AppError, errorHandler } from '../src/middleware/error-handler.js';
import { runMigrations } from '../db/migrate.js';
import { seedDatabase } from '../db/seed.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('DEMO-1: 19-table BCNF schema & indexes', () => {
  it('defines strictly 19 tables, 6-digit pairing_code check, and optimized indexes', async () => {
    const sqlPath = path.resolve(__dirname, '../db/migrations/001_init.sql');
    const sql = await fs.readFile(sqlPath, 'utf8');
    const matches = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_]+)/gi)].map((m) => m[1]);

    const expectedTables = [
      'elder_user',
      'caregiver',
      'caregiver_account',
      'admin_user',
      'elder_allergy',
      'elder_chronic_condition',
      'treating_doctor',
      'elder_caregiver_link',
      'emergency_contact',
      'emergency_event',
      'emergency_action',
      'saved_hospital',
      'hospital_specialty',
      'visit_plan',
      'reminder',
      'daily_checkin',
      'notification',
      'voice_interaction',
      'location_log',
    ];

    assert.equal(matches.length, 19);
    assert.deepEqual(matches, expectedTables);
    assert.match(sql, /CHECK \(pairing_code ~ '\^\[0-9\]\{6\}\$'\)/);

    const redundantIndexes = [
      'idx_elder_allergy_user',
      'idx_elder_condition_user',
      'idx_treating_doctor_user',
      'idx_link_user',
      'idx_emergency_contact_user',
      'idx_saved_hospital_user',
    ];
    for (const idx of redundantIndexes) {
      assert.equal(sql.includes(idx), false, `Redundant index ${idx} should not exist`);
    }

    assert.ok(sql.includes('(caregiver_id, consent_status)'));
    assert.ok(sql.includes("(user_id, triggered_at DESC) WHERE status = 'active'"));
    assert.ok(sql.includes("(user_id, delivered_at DESC) WHERE status = 'unread'"));
    assert.ok(sql.includes('(caregiver_id, delivered_at DESC) WHERE caregiver_id IS NOT NULL'));
  });
});

describe('DEMO-1: Migration tracking & seed production guard', () => {
  it('skips already-applied migrations recorded in _meta.schema_migrations', async () => {
    const executed = [];
    const fakePool = {
      async connect() {
        return {
          async query(q) {
            executed.push(q);
            if (q.includes('SELECT filename FROM _meta.schema_migrations')) {
              return {
                rows: [
                  { filename: '001_init.sql' },
                  { filename: '002_deferrable_contact_priority.sql' },
                ],
              };
            }
            return { rows: [] };
          },
          release() {},
        };
      },
    };

    await runMigrations({ reset: false, dbPool: fakePool });
    const inserts = executed.filter((q) => q.includes('INSERT INTO _meta.schema_migrations'));
    assert.equal(inserts.length, 0);
  });

  it('refuses to run seedDatabase when NODE_ENV is production', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await assert.rejects(() => seedDatabase({}), /production/i);
    } finally {
      if (prev === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prev;
      }
    }
  });
});

describe('DEMO-1: Startup env validation (src/config/env.js)', () => {
  it('validates valid env and applies defaults', () => {
    const env = parseEnv({
      DATABASE_URL: 'postgresql://rafiq:pass@localhost:5432/rafiq_demo',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-access-secret-123456',
      JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
    });

    assert.equal(env.NODE_ENV, 'development');
    assert.equal(env.HOST, '0.0.0.0');
    assert.equal(env.PORT, 3000);
  });

  it('throws on missing or invalid DATABASE_URL, REDIS_URL, or JWT secrets', () => {
    assert.throws(
      () =>
        parseEnv({
          DATABASE_URL: 'http://wrong',
          REDIS_URL: 'redis://localhost:6379',
          JWT_SECRET: 'test-access-secret-123456',
          JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
        }),
      /Invalid environment configuration/
    );
    assert.throws(
      () =>
        parseEnv({
          DATABASE_URL: 'postgresql://localhost/db',
          REDIS_URL: '',
          JWT_SECRET: 'test-access-secret-123456',
          JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
        }),
      /Invalid environment configuration/
    );
    assert.throws(
      () =>
        parseEnv({
          DATABASE_URL: 'postgresql://localhost/db',
          REDIS_URL: 'redis://localhost:6379',
        }),
      /JWT_SECRET/
    );
  });
});

describe('DEMO-1: DB withTransaction helper (SOLID D)', () => {
  it('commits and releases client on success', async () => {
    const log = [];
    const fakePool = {
      async connect() {
        return {
          async query(q) {
            log.push(q);
          },
          release() {
            log.push('RELEASE');
          },
        };
      },
    };

    const out = await withTransaction(async (client) => {
      await client.query('INSERT');
      return 'ok';
    }, fakePool);

    assert.equal(out, 'ok');
    assert.deepEqual(log, ['BEGIN', 'INSERT', 'COMMIT', 'RELEASE']);
  });

  it('rolls back and releases client on error', async () => {
    const log = [];
    const fakePool = {
      async connect() {
        return {
          async query(q) {
            log.push(q);
          },
          release() {
            log.push('RELEASE');
          },
        };
      },
    };

    await assert.rejects(
      () =>
        withTransaction(async () => {
          throw new Error('boom');
        }, fakePool),
      /boom/
    );

    assert.deepEqual(log, ['BEGIN', 'ROLLBACK', 'RELEASE']);
  });
});

describe('DEMO-1: Redis key builders', () => {
  it('builds consistent namespaced keys', () => {
    assert.equal(keys.otp('+201000000001'), 'otp:+201000000001');
    assert.equal(keys.otpReset('+201000000001'), 'otp:reset:+201000000001');
    assert.equal(keys.otpRate('+201000000001'), 'otp:rate:+201000000001');
    assert.equal(keys.idem('u1', 'POST:/api/test', 'k1'), 'idem:u1:POST:/api/test:k1');
    assert.equal(keys.sosState('ev1'), 'sos:ev1:state');
  });
});

describe('DEMO-1: Arabic-Indic to E.164 phone normalization', () => {
  it('converts Arabic-Indic digits to Western digits', () => {
    assert.equal(toWesternDigits('٠١٠٠٠٠٠٠٠٠١'), '01000000001');
  });

  it('normalizes local, Arabic-Indic, and international Egyptian numbers', () => {
    assert.equal(normalizePhoneToE164('٠١٠٠٠٠٠٠٠٠١'), '+201000000001');
    assert.equal(normalizePhoneToE164('0100 000 0001'), '+201000000001');
    assert.equal(normalizePhoneToE164('00201000000001'), '+201000000001');
    assert.equal(normalizePhoneToE164('+201000000001'), '+201000000001');
  });

  it('throws bilingual AppError for invalid phone numbers', () => {
    assert.throws(
      () => normalizePhoneToE164('12345'),
      (err) => err instanceof AppError && err.status === 400 && err.code === 'INVALID_PHONE'
    );
  });

  it('persists normalized query params on req.normalizedQuery and skips empty optional strings', async () => {
    const testApp = express();
    testApp.use(express.json());
    testApp.use(normalizePhoneMiddleware());
    testApp.post('/echo', (req, res) => {
      res.json({ body: req.body, normalizedQuery: req.normalizedQuery });
    });
    testApp.use(errorHandler);

    const server = testApp.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const { port } = server.address();
      const res = await fetch(
        `http://127.0.0.1:${port}/echo?phone=${encodeURIComponent('٠١٠٠٠٠٠٠٠٠١')}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ phone: '01000000002', companion_phone: '   ' }),
        }
      );

      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.body.phone, '+201000000002');
      assert.equal(data.body.companion_phone, '   ');
      assert.equal(data.normalizedQuery.phone, '+201000000001');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('DEMO-1: Express /health, malformed JSON, and bilingual error envelope', () => {
  it('handles /health, 404, invalid phone, and malformed JSON (400 INVALID_JSON)', async () => {
    const app = createApp();
    const server = app.listen(0, '127.0.0.1');

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}`;

      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.status, 'ok');

      const missingRes = await fetch(`${base}/does-not-exist`);
      assert.equal(missingRes.status, 404);
      const missingBody = await missingRes.json();
      assert.equal(missingBody.error.code, 'NOT_FOUND');
      assert.ok(missingBody.error.message_ar);
      assert.ok(missingBody.error.message_en);

      const badPhoneRes = await fetch(`${base}/health?phone=123`);
      assert.equal(badPhoneRes.status, 400);
      const badPhoneBody = await badPhoneRes.json();
      assert.equal(badPhoneBody.error.code, 'INVALID_PHONE');

      const badJsonRes = await fetch(`${base}/health`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"broken": ',
      });
      assert.equal(badJsonRes.status, 400);
      const badJsonBody = await badJsonRes.json();
      assert.equal(badJsonBody.error.code, 'INVALID_JSON');
      assert.ok(badJsonBody.error.message_ar);
      assert.ok(badJsonBody.error.message_en);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
