import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import {
  updateMedicalCardSchema,
  normalizeAllergies,
  normalizeConditions,
} from '../src/features/medical-card/medical-card-schemas.js';
import { createMedicalCardController } from '../src/features/medical-card/medical-card-controller.js';
import { createMedicalCardRepository } from '../src/features/medical-card/medical-card-repository.js';
import { createMedicalCardService } from '../src/features/medical-card/medical-card-service.js';
import { createMedicalCardRouter } from '../src/features/medical-card/medical-card-routes.js';
import { validate } from '../src/utils/validate.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';

const DOCTOR = {
  doctor_name: 'Dr. Karim',
  doctor_specialty: 'Cardiology',
  doctor_phone: '+20 100 456 7890',
};

const parse = (body) => validate(updateMedicalCardSchema, body);
const rejects = (body, label = JSON.stringify(body)) =>
  assert.throws(
    () => parse(body),
    (error) => error.status === 400 && error.code === 'VALIDATION_ERROR',
    label
  );

test('schema: valid partial and full payloads are accepted', () => {
  assert.deepEqual(parse({ blood_type: 'O+' }), { blood_type: 'O+' });
  assert.deepEqual(parse({ allergies: [] }), { allergies: [] });
  assert.deepEqual(parse({ chronic_conditions: [] }), { chronic_conditions: [] });
  assert.deepEqual(parse({ emergency_notes: '' }), { emergency_notes: '' });
  assert.equal(parse({ ...DOCTOR }).doctor_phone, DOCTOR.doctor_phone);
  const full = parse({
    blood_type: 'AB-',
    allergies: ['Penicillin', { name: 'Dust', severity: 'low' }],
    chronic_conditions: ['Diabetes'],
    ...DOCTOR,
    emergency_notes: 'Carries a meter.',
  });
  assert.equal(full.allergies.length, 2);
});

test('schema: blood type must be A, B, AB or O followed by + or -', () => {
  for (const ok of ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']) {
    assert.equal(parse({ blood_type: ok }).blood_type, ok);
  }
  for (const bad of ['', 'a+', 'C+', 'O', 'O++', 'AB', '+', 'O +']) {
    rejects({ blood_type: bad });
  }
});

test('schema: allergy severity must be high, mod or low; names must be non-empty', () => {
  for (const severity of ['high', 'mod', 'low']) {
    parse({ allergies: [{ name: 'Dust', severity }] });
  }
  rejects({ allergies: [{ name: 'Dust', severity: 'severe' }] });
  rejects({ allergies: [{ name: 'Dust' }] });
  rejects({ allergies: [{ severity: 'low' }] });
  rejects({ allergies: [''] });
  rejects({ allergies: ['   '] });
  rejects({ allergies: [5] });
  rejects({ allergies: 'Dust' });
});

test('schema: explicit null is rejected for every field (omitted is not the same as null)', () => {
  for (const field of [
    'blood_type',
    'allergies',
    'chronic_conditions',
    'doctor_name',
    'doctor_specialty',
    'doctor_phone',
    'emergency_notes',
  ]) {
    rejects({ blood_type: 'O+', [field]: null }, `${field}: null`);
  }
  // All three doctor fields null together is rejected too: clearing is not defined.
  rejects({ doctor_name: null, doctor_specialty: null, doctor_phone: null });
  // Omitted doctor fields are fine and mean "leave the doctor alone".
  assert.equal(Object.hasOwn(parse({ blood_type: 'O+' }), 'doctor_name'), false);
});

test('schema: the three doctor fields must be sent together', () => {
  rejects({ doctor_name: 'Dr' });
  rejects({ doctor_name: 'Dr', doctor_specialty: 'GP' });
  rejects({ doctor_specialty: 'GP', doctor_phone: '+20 100' });
  rejects({ ...DOCTOR, doctor_name: '' });
});

test('schema: an empty body or unknown fields only are rejected', () => {
  rejects({});
  rejects({ unknown: 1 });
  rejects({ elder_id: ELDER });
});

test('schema: a GET payload can be sent back as-is; identity and audit fields are ignored', () => {
  const body = parse({
    elder_id: ELDER,
    blood_type: 'O+',
    allergies: ['Penicillin'],
    chronic_conditions: ['Diabetes'],
    ...DOCTOR,
    emergency_notes: 'x',
    updated_at: '2026-10-23T10:30:00Z',
    updated_by_name: 'Fatma',
    created_by_caregiver_id: 'attacker',
    medical_updated_by: 'attacker',
  });
  assert.equal(Object.hasOwn(body, 'created_by_caregiver_id'), false);
  assert.equal(Object.hasOwn(body, 'medical_updated_by'), false);
});

test('allergies: strings default to mod, names de-duplicate case-insensitively, later entry wins', () => {
  assert.deepEqual(normalizeAllergies(['Penicillin']), [{ name: 'Penicillin', severity: 'mod' }]);
  assert.deepEqual(
    normalizeAllergies([
      { name: 'Dust', severity: 'low' },
      'Penicillin',
      { name: 'dust', severity: 'high' },
      'PENICILLIN',
    ]),
    [
      { name: 'dust', severity: 'high' },
      { name: 'PENICILLIN', severity: 'mod' },
    ]
  );
  assert.deepEqual(normalizeConditions(['Diabetes', 'diabetes', 'Asthma']), ['diabetes', 'Asthma']);
  assert.deepEqual(normalizeAllergies([]), []);
});

function recordingHarness({ failAt } = {}) {
  const ops = [];
  let committed = false;
  const step =
    (name) =>
    async (...args) => {
      ops.push([name, ...args.slice(1)]);
      if (failAt === name) throw new Error(`fail at ${name}`);
      if (name === 'lockElder') return true;
      if (name === 'findCaregiverName') return 'Fatma';
      return undefined;
    };
  const repo = {
    lockElder: step('lockElder'),
    findCaregiverName: step('findCaregiverName'),
    updateElderCard: step('updateElderCard'),
    replaceAllergies: step('replaceAllergies'),
    replaceConditions: step('replaceConditions'),
    setPrimaryDoctor: step('setPrimaryDoctor'),
    findElderCard: async () => ({ user_id: ELDER, blood_type: 'O+' }),
    listAllergies: async () => [],
    listConditions: async () => [],
    listDoctors: async () => [],
  };
  const transaction = async (fn) => {
    const before = ops.length;
    try {
      const result = await fn({});
      committed = true;
      return result;
    } catch (error) {
      // Rollback: discard every operation the transaction recorded.
      ops.splice(before);
      throw error;
    }
  };
  return {
    service: createMedicalCardService({ repo, transaction }),
    ops,
    committed: () => committed,
  };
}

test('service: a full update runs every step in one transaction and returns the GET shape', async () => {
  const h = recordingHarness();
  const body = parse({
    blood_type: 'O+',
    allergies: ['Penicillin'],
    chronic_conditions: ['Diabetes'],
    ...DOCTOR,
    emergency_notes: 'note',
  });

  const card = await h.service.updateMedicalCard(ELDER, CAREGIVER, body);

  assert.deepEqual(
    h.ops.map(([name]) => name),
    [
      'lockElder',
      'findCaregiverName',
      'updateElderCard',
      'replaceAllergies',
      'replaceConditions',
      'setPrimaryDoctor',
    ]
  );
  assert.ok(h.committed());
  assert.equal(card.elder_id, ELDER);
  assert.equal(card.blood_type, 'O+');
  // Audit fields come from the authenticated caregiver.
  const cardOp = h.ops.find(([name]) => name === 'updateElderCard');
  assert.equal(cardOp[2].updatedBy, 'Fatma');
  const doctorOp = h.ops.find(([name]) => name === 'setPrimaryDoctor');
  assert.equal(doctorOp[2], CAREGIVER);
  assert.deepEqual(doctorOp[3], {
    name: 'Dr. Karim',
    specialty: 'Cardiology',
    phone: '+20 100 456 7890',
  });
});

test('service: omitted fields are untouched, [] clears, doctor is left alone when omitted', async () => {
  const h = recordingHarness();
  await h.service.updateMedicalCard(ELDER, CAREGIVER, parse({ blood_type: 'A-' }));
  assert.deepEqual(
    h.ops.map(([name]) => name),
    ['lockElder', 'findCaregiverName', 'updateElderCard']
  );

  const cleared = recordingHarness();
  await cleared.service.updateMedicalCard(
    ELDER,
    CAREGIVER,
    parse({ allergies: [], chronic_conditions: [] })
  );
  const replaceAllergies = cleared.ops.find(([name]) => name === 'replaceAllergies');
  const replaceConditions = cleared.ops.find(([name]) => name === 'replaceConditions');
  assert.deepEqual(replaceAllergies[2], []);
  assert.deepEqual(replaceConditions[2], []);
  assert.equal(
    cleared.ops.some(([name]) => name === 'setPrimaryDoctor'),
    false
  );
});

test('service: a failure at any step rolls everything back and surfaces the error', async () => {
  for (const failAt of [
    'updateElderCard',
    'replaceAllergies',
    'replaceConditions',
    'setPrimaryDoctor',
  ]) {
    const h = recordingHarness({ failAt });
    const body = parse({
      blood_type: 'O+',
      allergies: ['Penicillin'],
      chronic_conditions: ['Diabetes'],
      ...DOCTOR,
    });
    await assert.rejects(h.service.updateMedicalCard(ELDER, CAREGIVER, body), {
      message: `fail at ${failAt}`,
    });
    assert.equal(h.committed(), false, failAt);
    assert.deepEqual(h.ops, [], `${failAt}: nothing survives the rollback`);
  }
});

test('service: unknown elder or caregiver is a 404 and nothing else runs', async () => {
  const noElder = recordingHarness();
  noElder.service = createMedicalCardService({
    repo: { lockElder: async () => false },
    transaction: (fn) => fn({}),
  });
  await assert.rejects(
    noElder.service.updateMedicalCard(ELDER, CAREGIVER, parse({ blood_type: 'O+' })),
    (e) => e.status === 404 && e.code === 'ELDER_NOT_FOUND'
  );

  const calls = [];
  const noCaregiver = createMedicalCardService({
    repo: {
      lockElder: async () => true,
      findCaregiverName: async () => null,
      updateElderCard: async () => calls.push('updateElderCard'),
    },
    transaction: (fn) => fn({}),
  });
  await assert.rejects(
    noCaregiver.updateMedicalCard(ELDER, CAREGIVER, parse({ blood_type: 'O+' })),
    (e) => e.status === 404 && e.code === 'CAREGIVER_NOT_FOUND'
  );
  assert.deepEqual(calls, []);
});

test('repository SQL: clears the old primary before the doctor upsert, bound parameters only', async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
  };
  const repo = createMedicalCardRepository({ query: async () => ({ rows: [] }) });

  await repo.setPrimaryDoctor(client, ELDER, CAREGIVER, {
    name: 'Dr. Karim',
    specialty: 'Cardiology',
    phone: '+20 100 456 7890',
  });

  assert.match(calls[0].sql, /UPDATE treating_doctor\s+SET is_primary = false/);
  assert.deepEqual(calls[0].params, [ELDER]);
  assert.match(calls[1].sql, /ON CONFLICT \(user_id, doctor_phone\) DO UPDATE/);
  assert.match(calls[1].sql, /is_primary = true/);
  assert.deepEqual(calls[1].params, [
    ELDER,
    CAREGIVER,
    'Dr. Karim',
    'Cardiology',
    '+20 100 456 7890',
  ]);

  calls.length = 0;
  await repo.updateElderCard(client, ELDER, {
    bloodType: undefined,
    emergencyNotes: '',
    updatedBy: 'Fatma',
  });
  assert.deepEqual(calls[0].params, [ELDER, null, true, null, 'Fatma']);
  assert.match(calls[0].sql, /medical_updated_at = NOW\(\)/);

  calls.length = 0;
  await repo.updateElderCard(client, ELDER, { bloodType: 'O+', updatedBy: 'Fatma' });
  assert.deepEqual(calls[0].params, [ELDER, 'O+', false, null, 'Fatma']);
});

async function withRouter(user, fn) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/elders',
    createMedicalCardRouter({
      service: { updateMedicalCard: async () => ({ ok: true }) },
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
    await fn(`http://127.0.0.1:${server.address().port}/api/elders`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const put = (url, body, headers = {}) =>
  fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

test('route: web caregivers get WEB_PORTAL_READ_ONLY and elders are refused by role', async () => {
  await withRouter({ role: 'family', user_id: CAREGIVER, client_type: 'web' }, async (base) => {
    const response = await put(`${base}/${ELDER}/medical-card`, { blood_type: 'O+' });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'WEB_PORTAL_READ_ONLY');
  });
  await withRouter({ role: 'elder', user_id: ELDER }, async (base) => {
    const response = await put(`${base}/${ELDER}/medical-card`, { blood_type: 'O+' });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'FORBIDDEN');
  });
});

test('route chain: gate, consent, validation, handler — and no idempotency middleware', () => {
  const router = createMedicalCardRouter({ service: {} });
  const layer = router.stack.find((l) => l.route?.methods.put);
  const names = layer.route.stack.map((l) => l.name);
  assert.equal(names[1], 'requireMobileClientAuthorization');
  assert.ok(names.indexOf('validateUpdate') > names.indexOf('requireMobileClientAuthorization'));
  assert.equal(names.at(-1), 'updateMedicalCard');
  assert.ok(!names.some((name) => /idempot/i.test(name)));
});

test('controller: a body elder_id that differs from the URL is refused', () => {
  const controller = createMedicalCardController({ service: {} });
  const run = (elderId, bodyElderId) => {
    const req = { params: { elderId }, body: { blood_type: 'O+', elder_id: bodyElderId } };
    let received = 'not-called';
    controller.validateUpdate(req, {}, (error) => {
      received = error;
    });
    return { received, req };
  };

  const same = run(ELDER, ELDER);
  assert.equal(same.received, undefined);
  assert.equal(same.req.body.blood_type, 'O+');

  const mismatch = run(ELDER, OTHER);
  assert.equal(mismatch.received.status, 400);
  assert.equal(mismatch.received.code, 'VALIDATION_ERROR');
});
