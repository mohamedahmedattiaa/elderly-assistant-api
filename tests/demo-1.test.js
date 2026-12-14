import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { withTransaction } from '../src/infra/db.js';
import { keys } from '../src/infra/redis.js';
import { normalizePhoneToE164, toWesternDigits } from '../src/middleware/normalize-phone.js';
import { AppError } from '../src/middleware/error-handler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('DEMO-1: 19-table BCNF schema', () => {
  it('defines strictly 19 tables matching the ERD', async () => {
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
});

describe('DEMO-1: Express /health and bilingual error envelope', () => {
  it('returns 200 OK on GET /health and bilingual 404 on unknown routes', async () => {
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
      assert.ok(badPhoneBody.error.message_ar);
      assert.ok(badPhoneBody.error.message_en);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
