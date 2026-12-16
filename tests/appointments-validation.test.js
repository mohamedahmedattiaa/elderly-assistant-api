import test from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/app.js';
import { createJwtTokenProvider } from '../src/infra/jwt.js';
import {
  parseWith,
  listAppointmentsQuerySchema,
  createAppointmentSchema,
  updateAppointmentSchema,
} from '../src/features/appointments/appointments-schemas.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const HOSPITAL = '40000000-0000-4000-8000-000000000001';

const validCreate = {
  elder_id: ELDER,
  doctor_name: 'Dr. Karim',
  scheduled_at: '2026-11-01T09:30:00Z',
};

function code(fn) {
  try {
    fn();
  } catch (error) {
    assert.equal(error.status, 400);
    assert.ok(error.messageAr && error.messageEn, 'bilingual AppError');
    return error.code;
  }
  assert.fail('expected a validation error');
}

test('create schema accepts valid input, applies defaults and ignores unknown/identity fields', () => {
  const parsed = parseWith(createAppointmentSchema, {
    ...validCreate,
    hospital_id: HOSPITAL,
    caregiver_id: 'spoofed',
    user_id: 'spoofed',
  });
  assert.equal(parsed.reminder_enabled, true);
  assert.equal(parsed.hospital_id, HOSPITAL);
  assert.equal(parsed.caregiver_id, undefined);
  assert.equal(parsed.user_id, undefined);
  assert.equal(
    parseWith(createAppointmentSchema, { ...validCreate, hospital_id: null }).hospital_id,
    null
  );
});

test('create schema rejects invalid input with the established error codes', () => {
  const cases = [
    [{ ...validCreate, elder_id: 'nope' }, 'INVALID_ELDER_ID'],
    [{ ...validCreate, elder_id: undefined }, 'INVALID_ELDER_ID'],
    [{ ...validCreate, scheduled_at: '2026-11-01' }, 'INVALID_SCHEDULED_AT'],
    [{ ...validCreate, scheduled_at: '2026-13-45T10:00:00Z' }, 'INVALID_SCHEDULED_AT'],
    [{ ...validCreate, hospital_id: 'bad' }, 'INVALID_HOSPITAL_ID'],
    [{ ...validCreate, doctor_name: '   ' }, 'INVALID_APPOINTMENT_DATA'],
    [{ ...validCreate, doctor_name: 'x'.repeat(101) }, 'INVALID_APPOINTMENT_DATA'],
    [{ ...validCreate, family_note: 'x'.repeat(501) }, 'INVALID_APPOINTMENT_DATA'],
    [{ ...validCreate, reminder_enabled: 'yes' }, 'INVALID_APPOINTMENT_DATA'],
  ];
  for (const [body, expected] of cases) {
    assert.equal(
      code(() => parseWith(createAppointmentSchema, body)),
      expected,
      JSON.stringify(body)
    );
  }
});

test('update schema allows only known fields, nulls where optional, and rejects empty updates', () => {
  assert.deepEqual(
    parseWith(updateAppointmentSchema, {
      hospital_id: null,
      family_note: null,
      reminder_enabled: false,
      elder_id: 'ignored',
    }),
    { hospital_id: null, family_note: null, reminder_enabled: false }
  );

  assert.equal(
    code(() => parseWith(updateAppointmentSchema, {})),
    'NO_FIELDS_TO_UPDATE'
  );
  assert.equal(
    code(() => parseWith(updateAppointmentSchema, { elder_id: ELDER })),
    'NO_FIELDS_TO_UPDATE'
  );
  assert.equal(
    code(() => parseWith(updateAppointmentSchema, { doctor_name: null })),
    'INVALID_APPOINTMENT_DATA'
  );
  assert.equal(
    code(() => parseWith(updateAppointmentSchema, { scheduled_at: 'tomorrow' })),
    'INVALID_SCHEDULED_AT'
  );
  assert.equal(
    code(() => parseWith(updateAppointmentSchema, { hospital_id: 'x' })),
    'INVALID_HOSPITAL_ID'
  );
});

test('list query requires a UUID elder_id', () => {
  assert.equal(parseWith(listAppointmentsQuerySchema, { elder_id: ELDER }).elder_id, ELDER);
  assert.equal(
    code(() => parseWith(listAppointmentsQuerySchema, {})),
    'INVALID_ELDER_ID'
  );
  assert.equal(
    code(() => parseWith(listAppointmentsQuerySchema, { elder_id: '123' })),
    'INVALID_ELDER_ID'
  );
});

test('GET /api/appointments rejects a missing or malformed elder_id before any database access', async () => {
  const secret = 'appointments-validation-secret-123456';
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const tokens = createJwtTokenProvider({
    accessSecret: secret,
    refreshSecret: 'appointments-validation-refresh-123456',
  });
  // A caregiver must always name the elder; an elder omitting it reads their own
  // appointments (covered in appointments-slice.test.js).
  const token = tokens.issueAccess({
    user_id: '20000000-0000-4000-8000-000000000001',
    role: 'family',
    phone: '+201000000001',
  });
  const server = createApp().listen(0, '127.0.0.1');

  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const suffix of ['', '?elder_id=nope']) {
      const response = await fetch(`${base}/api/appointments${suffix}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, 400, suffix);
      const body = await response.json();
      assert.equal(body.error.code, 'INVALID_ELDER_ID');
      assert.ok(body.error.message_ar && body.error.message_en);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
});
