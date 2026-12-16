import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createHospitalsRouter } from '../src/features/hospitals/hospitals-routes.js';
import { createHospitalsService } from '../src/features/hospitals/hospitals-service.js';
import {
  isValidEgyptianPhone,
  toEgyptianLocalNumber,
  validateHospitalData,
} from '../src/features/hospitals/hospitals-schemas.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';
const HOSPITAL = '40000000-0000-4000-8000-000000000001';

// The pre-migration hand validator, kept as an oracle for everything except the
// phone rule (which is intentionally stricter now).
function legacyValidateHospitalData(data, { partial = false } = {}) {
  const { name, address, phone, latitude, longitude, is_24h_emergency, notes, specialties } = data;
  return !(
    (!partial &&
      (typeof name !== 'string' ||
        !name.trim() ||
        typeof address !== 'string' ||
        !address.trim() ||
        typeof phone !== 'string' ||
        !phone.trim())) ||
    (name !== undefined &&
      (typeof name !== 'string' || !name.trim() || name.trim().length > 150)) ||
    (address !== undefined &&
      (typeof address !== 'string' || !address.trim() || address.trim().length > 255)) ||
    (phone !== undefined &&
      (typeof phone !== 'string' || !phone.trim() || phone.trim().length > 30)) ||
    ((latitude !== undefined || !partial) &&
      (typeof latitude !== 'number' ||
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90)) ||
    ((longitude !== undefined || !partial) &&
      (typeof longitude !== 'number' ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180)) ||
    (is_24h_emergency !== undefined && typeof is_24h_emergency !== 'boolean') ||
    (notes !== undefined && notes !== null && typeof notes !== 'string') ||
    (specialties !== undefined &&
      (!Array.isArray(specialties) ||
        !specialties.every(
          (item) => typeof item === 'string' && item.trim().length > 0 && item.trim().length <= 80
        )))
  );
}

function accepts(data, options) {
  try {
    validateHospitalData(data, options);
    return true;
  } catch (error) {
    assert.equal(error.status, 400);
    assert.equal(error.code, 'INVALID_HOSPITAL_DATA');
    assert.ok(error.messageAr && error.messageEn);
    return false;
  }
}

const GOOD = {
  name: 'Clinic',
  address: '1 Main Street',
  phone: '+20 2 2415 0001',
  latitude: 30,
  longitude: 31,
};

test('validation parity: Zod accepts and rejects exactly what the legacy validator did', () => {
  const overrides = [
    {},
    { name: undefined },
    { name: '' },
    { name: '   ' },
    { name: 'x'.repeat(150) },
    { name: 'x'.repeat(151) },
    { name: 5 },
    { address: undefined },
    { address: 'a'.repeat(255) },
    { address: 'a'.repeat(256) },
    { phone: undefined },
    { phone: '' },
    { phone: 7 },
    { latitude: undefined },
    { latitude: 90 },
    { latitude: 90.5 },
    { latitude: -91 },
    { latitude: '30' },
    { latitude: Number.NaN },
    { latitude: Infinity },
    { longitude: 180 },
    { longitude: 181 },
    { longitude: null },
    { is_24h_emergency: true },
    { is_24h_emergency: 'yes' },
    { notes: null },
    { notes: 'ok' },
    { notes: 5 },
    { specialties: [] },
    { specialties: ['A', ' a ', 'B'] },
    { specialties: ['', 'A'] },
    { specialties: ['x'.repeat(81)] },
    { specialties: 'A' },
    { specialties: [1] },
  ];

  for (const partial of [false, true]) {
    for (const override of overrides) {
      const candidate = { ...GOOD, ...override };
      for (const key of Object.keys(candidate)) {
        if (candidate[key] === undefined) delete candidate[key];
      }
      const expected = legacyValidateHospitalData({ ...candidate }, { partial });
      assert.equal(
        accepts({ ...candidate }, { partial }),
        expected,
        `${partial ? 'partial' : 'create'} ${JSON.stringify(override)}`
      );
    }
  }

  // Partial updates: any subset is fine, an empty object is not.
  assert.equal(accepts({}, { partial: true }), false);
  assert.equal(accepts({ notes: null }, { partial: true }), true);
  assert.equal(accepts({ latitude: 200 }, { partial: true }), false);
});

test('specialties are trimmed, de-duplicated case-insensitively, and default to []', () => {
  const data = { ...GOOD, specialties: [' Cardiology ', 'cardiology', 'Neurology'] };
  validateHospitalData(data);
  assert.deepEqual(data.specialties, ['Cardiology', 'Neurology']);

  const none = { ...GOOD };
  validateHospitalData(none);
  assert.deepEqual(none.specialties, []);
});

test('Egyptian phone: every project example and the supported formats pass', () => {
  const valid = [
    '+20 2 2415 0001', // docs
    '+20 2 1234 5678', // tests/hospitals.test.js
    '02 2345 6789', // phone-normalization-scope test
    '+2034371001', // seed data
    '+2034372002',
    '+2034373003',
    '01012345678',
    '+20 101 234 5678',
    '0020 111 234 5678',
    '2012 3456 7890',
    '(010) 1234-5678',
    '٠١٠١٢٣٤٥٦٧٨', // Arabic-Indic digits
    '0223456789',
    '034371001',
    '0482345678', // 0[3-9] + 8 digits
  ];
  for (const phone of valid) {
    assert.ok(isValidEgyptianPhone(phone), phone);
    assert.ok(accepts({ ...GOOD, phone }), `create ${phone}`);
  }
});

test('Egyptian phone: hotlines, free text and malformed numbers are rejected', () => {
  const invalid = [
    '123',
    '16123',
    '19059',
    'call reception',
    'N/A',
    '0',
    '01312345678', // 013 is not a mobile prefix
    '0101234567', // too short
    '010123456789', // too long
    '022345678', // landline too short
    '+1 202 555 0100',
    '+44 20 7946 0958',
    '++20 2 2415 0001',
    '0101234567a',
    '+20 x 2 2415 0001',
  ];
  for (const phone of invalid) {
    assert.equal(isValidEgyptianPhone(phone), false, phone);
    assert.equal(accepts({ ...GOOD, phone }), false, `create ${phone}`);
  }
});

test('Egyptian phone: normalisation for validation only, stored value is untouched', () => {
  assert.equal(toEgyptianLocalNumber('+20 2 2415 0001'), '0224150001');
  assert.equal(toEgyptianLocalNumber('0020 10 1234 5678'), '01012345678');
  assert.equal(toEgyptianLocalNumber('20 10 1234 5678'), '01012345678');
  assert.equal(toEgyptianLocalNumber('٠١٠-١٢٣٤-٥٦٧٨'), '01012345678');

  const data = { ...GOOD, phone: '  +20 2 2415 0001  ' };
  validateHospitalData(data);
  assert.equal(data.phone, '  +20 2 2415 0001  ', 'validation does not rewrite the phone');
});

test('Egyptian phone: only validated when supplied on update; notes/other fields are unaffected', () => {
  assert.equal(accepts({ name: 'Renamed' }, { partial: true }), true);
  assert.equal(accepts({ phone: 'bad' }, { partial: true }), false);
  assert.equal(accepts({ phone: '01012345678' }, { partial: true }), true);
});

async function withRouter({ user, service }, fn) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/hospitals',
    createHospitalsRouter({
      service,
      authMiddleware: (req, _res, next) => {
        req.user = user;
        next();
      },
    })
  );
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}/api/hospitals`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const send = (url, method, body) =>
  fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

test('an elder omitting elder_id lists their own saved hospitals; another elder is refused', async () => {
  const calls = [];
  const service = {
    listSaved: async (elderId) => {
      calls.push(elderId);
      return [];
    },
  };
  await withRouter({ user: { role: 'elder', user_id: ELDER }, service }, async (base) => {
    const own = await send(`${base}/saved`, 'GET');
    assert.equal(own.status, 200);
    assert.deepEqual(await own.json(), { saved_hospitals: [] });
    assert.deepEqual(calls, [ELDER]);

    const other = await send(`${base}/saved?elder_id=${OTHER}`, 'GET');
    assert.equal(other.status, 403);
    assert.deepEqual(calls, [ELDER]);
  });
});

test('web caregivers are refused on create, update and delete before any lookup', async () => {
  await withRouter(
    { user: { role: 'family', user_id: CAREGIVER, client_type: 'web' }, service: {} },
    async (base) => {
      for (const [method, path, body] of [
        ['POST', '', { user_id: ELDER }],
        ['PUT', `/${HOSPITAL}`, { name: 'x' }],
        ['DELETE', `/${HOSPITAL}`, undefined],
      ]) {
        const response = await send(`${base}${path}`, method, body);
        assert.equal(response.status, 403, `${method} ${path}`);
        assert.equal((await response.json()).error.code, 'WEB_PORTAL_READ_ONLY');
      }
    }
  );
});

test('route chains: POST has optional idempotency after consent; PUT and DELETE have none', () => {
  const router = createHospitalsRouter({
    service: {},
    idempotencyMiddleware: function sharedIdempotency(_req, _res, next) {
      next();
    },
  });
  const chain = (path, method) =>
    router.stack
      .find((l) => l.route?.path === path && l.route.methods[method])
      .route.stack.map((l) => l.name);

  const post = chain('/', 'post');
  assert.equal(post[1], 'requireMobileClientAuthorization');
  assert.equal(post.at(-2), 'sharedIdempotency');
  assert.equal(post.at(-1), 'create');
  assert.ok(post.indexOf('sharedIdempotency') > post.indexOf('setElderFromBody'));
  assert.ok(!chain('/:hospitalId', 'put').includes('sharedIdempotency'));
  assert.ok(!chain('/:hospitalId', 'delete').includes('sharedIdempotency'));
  assert.ok(!chain('/saved', 'get').includes('sharedIdempotency'));
});

test('service: duplicate name is 409, missing hospital is 404, socket payload is unchanged', async () => {
  const duplicate = Object.assign(new Error('dup'), {
    code: '23505',
    constraint: 'saved_hospital_user_id_name_key',
  });
  const tx = (fn) => fn({});
  const service = createHospitalsService({
    transaction: tx,
    repo: {
      insertHospital: async () => {
        throw duplicate;
      },
      deleteHospital: async () => null,
      updateHospitalFields: async () => {
        throw duplicate;
      },
      findHospitalForElder: async () => null,
    },
  });

  await assert.rejects(
    service.createHospital(ELDER, CAREGIVER, { ...GOOD, specialties: [] }),
    (e) => e.status === 409 && e.code === 'HOSPITAL_ALREADY_EXISTS'
  );
  await assert.rejects(
    service.updateHospital(HOSPITAL, ELDER, { name: 'Dup' }),
    (e) => e.status === 409 && e.code === 'HOSPITAL_ALREADY_EXISTS'
  );
  await assert.rejects(
    service.updateHospital(HOSPITAL, ELDER, { specialties: [] }),
    (e) => e.status === 404 && e.code === 'HOSPITAL_NOT_FOUND'
  );
  await assert.rejects(
    service.deleteHospital(HOSPITAL, ELDER),
    (e) => e.status === 404 && e.code === 'HOSPITAL_NOT_FOUND'
  );

  const emitted = [];
  const publisher = createHospitalsService({
    repo: { findApprovedCaregiverIds: async () => ['c1'] },
    socket: {
      toElder: (id, event, payload) => emitted.push(['elder', id, event, payload]),
      toCaregiver: (id, event, payload) => emitted.push(['caregiver', id, event, payload]),
    },
  });
  await publisher.publishSync(ELDER);
  assert.deepEqual(emitted, [
    ['elder', ELDER, 'saved_hospitals_synced', { elder_id: ELDER }],
    ['caregiver', 'c1', 'saved_hospitals_synced', { elder_id: ELDER }],
  ]);
});
