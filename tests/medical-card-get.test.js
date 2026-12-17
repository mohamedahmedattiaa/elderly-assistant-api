import test from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/app.js';
import { createMedicalCardRouter } from '../src/features/medical-card/medical-card-routes.js';
import { createJwtTokenProvider } from '../src/infra/jwt.js';

const ELDER_ID = '10000000-0000-4000-8000-000000000001';
const OTHER_ELDER_ID = '10000000-0000-4000-8000-000000000002';

function fakeQuery({ elder = null } = {}) {
  const calls = [];
  const fn = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('FROM elder_user')) {
      return { rows: elder ? [elder] : [], rowCount: elder ? 1 : 0 };
    }
    if (sql.includes('FROM elder_allergy')) {
      return {
        rows: [
          { allergy_id: 'a1', allergy_name: 'Penicillin', severity: 'high' },
          { allergy_id: 'a2', allergy_name: 'Dust', severity: 'low' },
        ],
        rowCount: 2,
      };
    }
    if (sql.includes('FROM elder_chronic_condition')) {
      return {
        rows: [
          { condition_id: 'c1', condition_name: 'Diabetes' },
          { condition_id: 'c2', condition_name: 'Hypertension' },
        ],
        rowCount: 2,
      };
    }
    if (sql.includes('FROM treating_doctor')) {
      return {
        rows: [
          {
            doctor_id: 'd1',
            doctor_name: 'Dr. Secondary',
            doctor_specialty: 'GP',
            doctor_phone: '+201000000002',
            is_primary: false,
          },
          {
            doctor_id: 'd2',
            doctor_name: 'Dr. Primary',
            doctor_specialty: 'Cardiology',
            doctor_phone: '+201000000003',
            is_primary: true,
          },
        ],
        rowCount: 2,
      };
    }
    throw new Error(`Unexpected SQL in test: ${sql}`);
  };
  fn.calls = calls;
  return fn;
}

async function withApp(query, fn) {
  const secret = 'medical-card-get-test-secret-123456';
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const tokens = createJwtTokenProvider({
    accessSecret: secret,
    refreshSecret: 'medical-card-get-test-refresh-123456',
  });
  const app = createApp({ medicalCardRouter: createMedicalCardRouter({ query }) });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (path, role, userId) => {
      const response = await fetch(`${base}${path}`, {
        headers: {
          Authorization: `Bearer ${tokens.issueAccess({
            user_id: userId,
            role,
            phone: '+201000000001',
          })}`,
        },
      });
      return { status: response.status, body: await response.json() };
    };
    await fn(get);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
}

test('GET /api/elders/:id/medical-card returns the documented flat contract', async () => {
  const query = fakeQuery({
    elder: {
      user_id: ELDER_ID,
      name: 'Nadia',
      blood_type: 'O+',
      emergency_notes: 'Carries a glucose meter.',
      medical_updated_at: '2026-10-23T10:30:00.000Z',
      medical_updated_by: 'Fatma',
    },
  });

  await withApp(query, async (get) => {
    const { status, body } = await get(`/api/elders/${ELDER_ID}/medical-card`, 'elder', ELDER_ID);

    assert.equal(status, 200);
    assert.deepEqual(body, {
      elder_id: ELDER_ID,
      blood_type: 'O+',
      allergies: ['Penicillin', 'Dust'],
      chronic_conditions: ['Diabetes', 'Hypertension'],
      doctor_name: 'Dr. Primary',
      doctor_specialty: 'Cardiology',
      doctor_phone: '+201000000003',
      emergency_notes: 'Carries a glucose meter.',
      updated_at: '2026-10-23T10:30:00.000Z',
      updated_by_name: 'Fatma',
    });
    assert.ok(body.allergies.every((item) => typeof item === 'string'));
    assert.ok(body.chronic_conditions.every((item) => typeof item === 'string'));
    assert.equal(body.medical_card, undefined);
    // Every lookup is scoped to the requested elder with bound parameters.
    for (const call of query.calls) {
      assert.deepEqual(call.params, [ELDER_ID]);
    }
  });
});

test('medical-card GET returns null doctor fields when no primary doctor exists', async () => {
  const base = fakeQuery({
    elder: {
      user_id: ELDER_ID,
      blood_type: null,
      emergency_notes: null,
      medical_updated_at: null,
      medical_updated_by: null,
    },
  });
  const query = async (sql, params) =>
    sql.includes('FROM treating_doctor') ? { rows: [], rowCount: 0 } : base(sql, params);

  await withApp(query, async (get) => {
    const { status, body } = await get(`/api/elders/${ELDER_ID}/medical-card`, 'elder', ELDER_ID);
    assert.equal(status, 200);
    assert.equal(body.doctor_name, null);
    assert.equal(body.doctor_specialty, null);
    assert.equal(body.doctor_phone, null);
  });
});

test('medical-card GET returns a bilingual 404 for a missing elder', async () => {
  await withApp(fakeQuery({ elder: null }), async (get) => {
    const { status, body } = await get(`/api/elders/${ELDER_ID}/medical-card`, 'elder', ELDER_ID);
    assert.equal(status, 404);
    assert.equal(body.error.code, 'ELDER_NOT_FOUND');
    assert.ok(body.error.message_ar);
    assert.ok(body.error.message_en);
  });
});

test('medical-card GET still enforces access control without a database', async () => {
  const query = fakeQuery({ elder: { user_id: ELDER_ID } });

  await withApp(query, async (get) => {
    const other = await get(`/api/elders/${OTHER_ELDER_ID}/medical-card`, 'elder', ELDER_ID);
    assert.equal(other.status, 403);

    const admin = await get(
      `/api/elders/${ELDER_ID}/medical-card`,
      'admin',
      '30000000-0000-4000-8000-000000000001'
    );
    assert.equal(admin.status, 403);

    const badId = await get('/api/elders/not-a-uuid/medical-card', 'elder', ELDER_ID);
    assert.equal(badId.status, 400);
    assert.equal(query.calls.length, 0);
  });
});
