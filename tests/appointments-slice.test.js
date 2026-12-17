import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createAppointmentsRouter } from '../src/features/appointments/appointments-routes.js';
import { createAppointmentsService } from '../src/features/appointments/appointments-service.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';
const APPT = '50000000-0000-4000-8000-000000000001';

const VALID = { elder_id: ELDER, doctor_name: 'Dr. Karim', scheduled_at: '2026-11-01T09:30:00Z' };

async function withRouter({ user, service, idempotencyMiddleware }, fn) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/appointments',
    createAppointmentsRouter({
      service,
      idempotencyMiddleware,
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
    await fn(`http://127.0.0.1:${server.address().port}/api/appointments`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const send = (url, method, body, headers = {}) =>
  fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

test('an elder omitting elder_id lists their own appointments; another elder is refused', async () => {
  const calls = [];
  const service = {
    listAppointments: async (elderId) => {
      calls.push(elderId);
      return { upcoming: [], past: [] };
    },
  };
  await withRouter({ user: { role: 'elder', user_id: ELDER }, service }, async (base) => {
    const own = await send(base, 'GET');
    assert.equal(own.status, 200);
    assert.deepEqual(await own.json(), { upcoming: [], past: [] });
    assert.deepEqual(calls, [ELDER]);

    const other = await send(`${base}?elder_id=${OTHER}`, 'GET');
    assert.equal(other.status, 403);
    assert.deepEqual(calls, [ELDER]);
  });
});

test('web caregivers are refused on create, update and cancel before any lookup', async () => {
  await withRouter(
    { user: { role: 'family', user_id: CAREGIVER, client_type: 'web' }, service: {} },
    async (base) => {
      for (const [method, path, body] of [
        ['POST', '', VALID],
        ['PATCH', `/${APPT}`, { doctor_name: 'X' }],
        ['PATCH', `/${APPT}/cancel`, undefined],
      ]) {
        const response = await send(`${base}${path}`, method, body);
        assert.equal(response.status, 403, `${method} ${path}`);
        assert.equal((await response.json()).error.code, 'WEB_PORTAL_READ_ONLY');
      }
    }
  );
});

test('create: malformed bodies keep their 400 codes before consent', async () => {
  await withRouter({ user: { role: 'family', user_id: CAREGIVER }, service: {} }, async (base) => {
    const cases = [
      [{ ...VALID, elder_id: 'nope' }, 'INVALID_ELDER_ID'],
      [{ ...VALID, scheduled_at: 'tomorrow' }, 'INVALID_SCHEDULED_AT'],
      [{ ...VALID, doctor_name: '  ' }, 'INVALID_APPOINTMENT_DATA'],
    ];
    for (const [body, code] of cases) {
      const response = await send(base, 'POST', body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, code);
    }
  });
});

test('route chains: create has gate, validation, consent, then idempotency; patch and cancel have none', () => {
  const router = createAppointmentsRouter({
    service: {},
    idempotencyMiddleware: function sharedIdempotency(_req, _res, next) {
      next();
    },
  });
  const chain = (path, method) =>
    router.stack
      .find((l) => l.route?.path === path && l.route.methods[method])
      .route.stack.map((l) => l.name);

  const create = chain('/', 'post');
  // [role, gate, validateCreate, consent, idempotency, create]
  assert.equal(create[1], 'requireMobileClientAuthorization');
  assert.equal(create[2], 'validateCreate');
  assert.equal(create[4], 'sharedIdempotency');
  assert.equal(create[5], 'create');
  assert.equal(create.length, 6);

  for (const [path, method] of [
    ['/:id', 'patch'],
    ['/:id/cancel', 'patch'],
  ]) {
    assert.ok(!chain(path, method).includes('sharedIdempotency'), `${method} ${path}`);
  }
  assert.ok(!chain('/', 'get').includes('sharedIdempotency'));
});

test('publishVisitPlan sends the unchanged payload to the elder and approved caregivers', async () => {
  const emitted = [];
  const service = createAppointmentsService({
    repo: { findApprovedCaregiverIds: async () => ['c1', 'c2'] },
    socket: {
      toElder: (id, event, payload) => emitted.push(['elder', id, event, payload]),
      toCaregiver: (id, event, payload) => emitted.push(['caregiver', id, event, payload]),
    },
  });
  const appointment = {
    appointment_id: APPT,
    hospital_id: null,
    doctor_name: 'Dr',
    department: null,
    specialty: null,
    scheduled_at: '2026-11-01T09:30:00.000Z',
    companion_name: null,
    companion_relation: null,
    companion_phone: null,
    family_note: null,
    reminder_enabled: true,
    status: 'upcoming',
    created_by_caregiver_id: 'must-not-leak',
  };

  await service.publishVisitPlan(ELDER, appointment);

  assert.deepEqual(
    emitted.map(([kind, id, event]) => [kind, id, event]),
    [
      ['elder', ELDER, 'visit_plan_synced'],
      ['caregiver', 'c1', 'visit_plan_synced'],
      ['caregiver', 'c2', 'visit_plan_synced'],
    ]
  );
  assert.equal(emitted[0][3].user_id, ELDER);
  assert.equal(Object.hasOwn(emitted[0][3], 'created_by_caregiver_id'), false);
});

test('service: unknown hospital and missing/non-upcoming appointment keep their 404 codes', async () => {
  const tx = (fn) => fn({});
  const service = createAppointmentsService({
    transaction: tx,
    repo: {
      hospitalExistsForElder: async () => false,
      updateUpcomingAppointment: async () => null,
      cancelUpcomingAppointment: async () => null,
    },
  });
  await assert.rejects(
    service.createAppointment({ ...VALID, hospital_id: APPT, reminder_enabled: true }, CAREGIVER),
    (e) => e.status === 404 && e.code === 'HOSPITAL_NOT_FOUND'
  );
  await assert.rejects(
    service.updateAppointment(APPT, ELDER, { hospital_id: APPT }),
    (e) => e.status === 404 && e.code === 'HOSPITAL_NOT_FOUND'
  );
  await assert.rejects(
    service.updateAppointment(APPT, ELDER, { doctor_name: 'X' }),
    (e) => e.code === 'APPOINTMENT_NOT_FOUND_OR_NOT_UPCOMING'
  );
  await assert.rejects(
    service.cancelAppointment(APPT, ELDER),
    (e) => e.status === 404 && e.code === 'APPOINTMENT_NOT_FOUND'
  );
});

test('list split: only future, still-upcoming visits are upcoming; the boundary instant counts as upcoming', async (t) => {
  const NOW = Date.parse('2026-11-01T09:30:00.000Z');
  t.mock.method(Date, 'now', () => NOW);

  const row = (id, scheduledAt, status = 'upcoming') => ({
    appointment_id: id,
    scheduled_at: scheduledAt,
    status,
  });
  const rows = [
    row('long-ago', '2026-10-01T09:30:00.000Z'),
    row('one-ms-before', new Date(NOW - 1).toISOString()),
    row('exactly-now', new Date(NOW).toISOString()),
    row('one-ms-after', new Date(NOW + 1).toISOString()),
    row('next-week', '2026-11-08T09:30:00.000Z'),
    row('cancelled-future', '2026-11-05T09:30:00.000Z', 'cancelled'),
    row('completed-future', '2026-11-06T09:30:00.000Z', 'completed'),
    row('cancelled-past', '2026-10-05T09:30:00.000Z', 'cancelled'),
  ];

  const service = createAppointmentsService({
    repo: { listAppointmentsForElder: async () => rows },
  });
  const { upcoming, past } = await service.listAppointments(ELDER);

  assert.deepEqual(
    upcoming.map((appointment) => appointment.appointment_id),
    ['exactly-now', 'one-ms-after', 'next-week']
  );
  assert.deepEqual(
    past.map((appointment) => appointment.appointment_id),
    ['long-ago', 'one-ms-before', 'cancelled-future', 'completed-future', 'cancelled-past']
  );
  assert.equal(upcoming.length + past.length, rows.length, 'every row lands in exactly one list');
});

test('list split: no appointments gives two empty arrays', async () => {
  const service = createAppointmentsService({
    repo: { listAppointmentsForElder: async () => [] },
  });
  assert.deepEqual(await service.listAppointments(ELDER), { upcoming: [], past: [] });
});
