// Live end-to-end checks: real HTTP routes -> real Postgres -> real Socket.IO
// emissions received by real WebSocket clients. Skips itself when Postgres is
// unavailable so `npm test` stays green without infrastructure.
//
// Safety: it creates ONE temporary elder and THREE temporary caregivers with
// random identifiers, drives the routes against them, and deletes everything it
// created by id in `finally`. Nothing else is touched and no table is truncated.
import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomInt } from 'node:crypto';

import { pool } from '../src/infra/db.js';
import { createApp } from '../src/app.js';
import { createSocketGateway } from '../src/infra/socket.js';
import { createJwtTokenProvider, verifyAccessToken } from '../src/infra/jwt.js';
import { EVENTS } from '../src/infra/events.js';

const SECRET = 'socket-routes-integration-secret-123456';
const previousSecret = process.env.JWT_SECRET;
const tokens = createJwtTokenProvider({
  accessSecret: SECRET,
  refreshSecret: 'socket-routes-refresh-secret-123456',
});

const digits = (n) => Array.from({ length: n }, () => randomInt(0, 10)).join('');
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
const eventsOf = (client, name) => client.received.filter((entry) => entry.event === name);

let dbReady = false;
let httpServer;
let gateway;
let port;
const clients = new Set();
const fixture = { elder: null, linked: null, optedOut: null, stranger: null };
const created = { reminders: [], hospitals: [], appointments: [], checkins: [] };
let probes = [];

before(async () => {
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('db timeout')), 3000)),
    ]);
    await pool.query('SELECT 1 FROM elder_user LIMIT 1');
    dbReady = true;
  } catch {
    dbReady = false;
    return;
  }

  process.env.JWT_SECRET = SECRET;

  const elder = await pool.query(
    `INSERT INTO elder_user (name, phone, password_hash, pairing_code, is_verified)
     VALUES ('Socket Route Elder', $1, 'x', $2, true) RETURNING user_id`,
    [`+2010${digits(8)}`, digits(6)]
  );
  fixture.elder = elder.rows[0].user_id;

  async function caregiver(name, link) {
    const row = await pool.query(
      `INSERT INTO caregiver (name, phone, is_verified)
       VALUES ($1, $2, true) RETURNING caregiver_id`,
      [name, `+2011${digits(8)}`]
    );
    const id = row.rows[0].caregiver_id;
    if (link) {
      await pool.query(
        `INSERT INTO elder_caregiver_link
           (user_id, caregiver_id, relation_to_elder, consent_status,
            share_meds, caregiver_med_notifs, caregiver_daily_summary, consented_at)
         VALUES ($1, $2, 'child', 'approved', $3, $3, $3, now())`,
        [fixture.elder, id, link.shares]
      );
    }
    return id;
  }

  // linked: approved, shares medications and daily summaries.
  fixture.linked = await caregiver('Socket Linked', { shares: true });
  // optedOut: approved (so structural syncs reach them) but opted out of
  // medication and daily-summary notifications.
  fixture.optedOut = await caregiver('Socket OptedOut', { shares: false });
  // stranger: no link at all.
  fixture.stranger = await caregiver('Socket Stranger', null);

  httpServer = http.createServer();
  gateway = createSocketGateway(httpServer, {
    verifyToken: (token) => verifyAccessToken(token, SECRET),
  });

  // Wrap the gateway so each emission also records whether the row it announces
  // is already visible from a separate connection (i.e. committed).
  const probing = {
    ...gateway,
    toElder: (id, event, payload) => {
      probes.push(probe(event, payload));
      return gateway.toElder(id, event, payload);
    },
  };
  async function probe(event, payload) {
    if (event === EVENTS.REMINDER_SYNCED && payload.reminder?.reminder_id) {
      const r = await pool.query('SELECT 1 FROM reminder WHERE reminder_id = $1', [
        payload.reminder.reminder_id,
      ]);
      return { event, committed: r.rowCount === 1 };
    }
    if (event === EVENTS.VISIT_PLAN_SYNCED) {
      const r = await pool.query('SELECT 1 FROM visit_plan WHERE appointment_id = $1', [
        payload.appointment_id,
      ]);
      return { event, committed: r.rowCount === 1 };
    }
    if (event === EVENTS.ELDER_STATUS_UPDATE) {
      // Each status value announces a different committed change.
      const checks = {
        checked_in: 'SELECT 1 FROM daily_checkin WHERE user_id = $1',
        took_medicine: `SELECT 1 FROM reminder WHERE user_id = $1 AND status = 'completed'`,
        address_updated: 'SELECT 1 FROM elder_user WHERE user_id = $1 AND home_address IS NOT NULL',
      };
      const r = await pool.query(checks[payload.status], [payload.elder_id]);
      return { event, committed: r.rowCount >= 1 };
    }
    return { event, committed: true };
  }

  const app = createApp({ socket: probing });
  httpServer.on('request', app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  port = httpServer.address().port;
});

after(async () => {
  for (const client of clients) client.close();
  if (dbReady) {
    const elderId = fixture.elder;
    const caregiverIds = [fixture.linked, fixture.optedOut, fixture.stranger].filter(Boolean);
    try {
      if (elderId) {
        await pool.query('DELETE FROM notification WHERE user_id = $1', [elderId]);
        await pool.query('DELETE FROM visit_plan WHERE user_id = $1', [elderId]);
        await pool.query('DELETE FROM saved_hospital WHERE user_id = $1', [elderId]);
        await pool.query('DELETE FROM reminder WHERE user_id = $1', [elderId]);
        await pool.query('DELETE FROM daily_checkin WHERE user_id = $1', [elderId]);
        await pool.query('DELETE FROM elder_caregiver_link WHERE user_id = $1', [elderId]);
        await pool.query('DELETE FROM elder_user WHERE user_id = $1', [elderId]);
      }
      if (caregiverIds.length) {
        await pool.query('DELETE FROM caregiver WHERE caregiver_id = ANY($1::uuid[])', [
          caregiverIds,
        ]);
      }
    } catch (error) {
      console.error('[socket-routes] cleanup failed:', error.message);
    }
  }
  if (gateway) await gateway.close();
  if (httpServer?.listening) await new Promise((resolve) => httpServer.close(resolve));
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  await pool.end().catch(() => {});
});

function connect(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const received = [];
    const client = { received, close: () => ws.close() };
    clients.add(client);
    const timer = setTimeout(() => reject(new Error('socket connect timeout')), 4000);
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('websocket error'));
    });
    ws.addEventListener('message', (message) => {
      const data = String(message.data);
      if (data.startsWith('0')) ws.send(`40${JSON.stringify({ token })}`);
      else if (data === '2') ws.send('3');
      else if (data.startsWith('44')) {
        clearTimeout(timer);
        reject(new Error(`rejected: ${data}`));
      } else if (data.startsWith('42')) {
        const [event, payload] = JSON.parse(data.slice(2));
        received.push({ event, payload });
        if (event === EVENTS.CONNECTION_ACK) {
          clearTimeout(timer);
          resolve(client);
        }
      }
    });
  });
}

const elderToken = () =>
  tokens.issueAccess({ user_id: fixture.elder, role: 'elder', phone: '+201000000001' });
const familyToken = (id, client_type) =>
  tokens.issueAccess({ user_id: id, role: 'family', phone: '+201000000002', client_type });

async function call(method, path, token, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, body: json };
}

async function listeners() {
  const elder = await connect(elderToken());
  const linked = await connect(familyToken(fixture.linked, 'mobile'));
  const optedOut = await connect(familyToken(fixture.optedOut, 'mobile'));
  const stranger = await connect(familyToken(fixture.stranger, 'mobile'));
  probes = [];
  return { elder, linked, optedOut, stranger };
}

async function committedAtEmit() {
  const results = await Promise.all(probes);
  probes = [];
  return results;
}

test('reminder create: committed row, then elder + opted-in caregiver only', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const room = await listeners();

  const res = await call('POST', '/api/reminders', familyToken(fixture.linked, 'mobile'), {
    elder_id: fixture.elder,
    type: 'med',
    title: 'Socket test pill',
    scheduled_time: '09:00',
    remaining_pills: 10,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const reminder = res.body.reminder ?? res.body;
  created.reminders.push(reminder.reminder_id);
  await settle();

  for (const who of [room.elder, room.linked]) {
    const got = eventsOf(who, EVENTS.REMINDER_SYNCED);
    assert.equal(got.length, 1);
    assert.equal(got[0].payload.reminder.reminder_id, reminder.reminder_id);
    assert.equal(got[0].payload.reminder.user_id, fixture.elder);
  }
  for (const outsider of [room.optedOut, room.stranger]) {
    assert.equal(eventsOf(outsider, EVENTS.REMINDER_SYNCED).length, 0);
  }

  const emitted = await committedAtEmit();
  assert.ok(emitted.length >= 1);
  assert.ok(
    emitted.every((entry) => entry.committed),
    'emitted before commit'
  );
});

test('hospital create: saved_hospitals_synced reaches elder and every approved caregiver', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const room = await listeners();

  const response = await call('POST', '/api/hospitals', familyToken(fixture.linked, 'mobile'), {
    elder_id: fixture.elder,
    name: 'Socket Test Hospital',
    address: '1 Test Street, Cairo',
    phone: '0225750000',
    latitude: 30.05,
    longitude: 31.23,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  created.hospitals.push(response.body.hospital.hospital_id);
  await settle();

  for (const who of [room.elder, room.linked, room.optedOut]) {
    const got = eventsOf(who, EVENTS.SAVED_HOSPITALS_SYNCED);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].payload, { elder_id: fixture.elder });
  }
  assert.equal(eventsOf(room.stranger, EVENTS.SAVED_HOSPITALS_SYNCED).length, 0);
});

test('appointment create: visit_plan_synced payload after commit', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const room = await listeners();

  const scheduledAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  const res = await call('POST', '/api/appointments', familyToken(fixture.linked, 'mobile'), {
    elder_id: fixture.elder,
    doctor_name: 'Dr Socket',
    scheduled_at: scheduledAt,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const appointment = res.body.appointment ?? res.body;
  created.appointments.push(appointment.appointment_id);
  await settle();

  for (const who of [room.elder, room.linked, room.optedOut]) {
    const got = eventsOf(who, EVENTS.VISIT_PLAN_SYNCED);
    assert.equal(got.length, 1);
    assert.equal(got[0].payload.appointment_id, appointment.appointment_id);
    assert.equal(got[0].payload.user_id, fixture.elder);
    assert.equal(got[0].payload.doctor_name, 'Dr Socket');
  }
  assert.equal(eventsOf(room.stranger, EVENTS.VISIT_PLAN_SYNCED).length, 0);

  const emitted = await committedAtEmit();
  assert.ok(
    emitted.every((entry) => entry.committed),
    'emitted before commit'
  );
});

test('check-in: elder status reaches elder and daily-summary caregivers only', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const room = await listeners();

  const res = await call('POST', '/api/checkins', elderToken(), { mood: 'happy' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  await settle();

  for (const who of [room.elder, room.linked]) {
    const got = eventsOf(who, EVENTS.ELDER_STATUS_UPDATE);
    assert.equal(got.length, 1);
    assert.equal(got[0].payload.elder_id, fixture.elder);
    assert.equal(got[0].payload.status, 'checked_in');
    assert.equal(got[0].payload.mood, 'happy');
  }
  for (const outsider of [room.optedOut, room.stranger]) {
    assert.equal(eventsOf(outsider, EVENTS.ELDER_STATUS_UPDATE).length, 0);
  }

  const emitted = await committedAtEmit();
  assert.ok(
    emitted.every((entry) => entry.committed),
    'emitted before commit'
  );
});

test('medical-card PUT by a mobile caregiver persists and emits nothing', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const room = await listeners();

  const res = await call(
    'PUT',
    `/api/elders/${fixture.elder}/medical-card`,
    familyToken(fixture.linked, 'mobile'),
    { blood_type: 'O+', allergies: ['Penicillin'] }
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await settle();

  const stored = await pool.query('SELECT blood_type FROM elder_user WHERE user_id = $1', [
    fixture.elder,
  ]);
  assert.equal(stored.rows[0].blood_type, 'O+');
  for (const who of Object.values(room)) {
    assert.equal(who.received.filter((entry) => entry.event !== EVENTS.CONNECTION_ACK).length, 0);
  }
});

test('web-client caregiver writes are refused and emit nothing', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const room = await listeners();
  const web = familyToken(fixture.linked, 'web');

  const before = await pool.query('SELECT count(*)::int AS c FROM reminder WHERE user_id = $1', [
    fixture.elder,
  ]);

  const attempts = [
    [
      'POST',
      '/api/reminders',
      { elder_id: fixture.elder, type: 'med', title: 'x', scheduled_time: '09:00' },
    ],
    ['POST', '/api/hospitals', { elder_id: fixture.elder, name: 'x' }],
    ['POST', '/api/appointments', { elder_id: fixture.elder, doctor_name: 'x' }],
    ['PUT', `/api/elders/${fixture.elder}/medical-card`, { blood_type: 'A+' }],
  ];
  for (const [method, path, body] of attempts) {
    const res = await call(method, path, web, body);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(
      res.body.code ?? res.body.error?.code,
      'WEB_PORTAL_READ_ONLY',
      `${method} ${path}`
    );
  }
  await settle();

  const after = await pool.query('SELECT count(*)::int AS c FROM reminder WHERE user_id = $1', [
    fixture.elder,
  ]);
  assert.equal(after.rows[0].c, before.rows[0].c);
  const stored = await pool.query('SELECT blood_type FROM elder_user WHERE user_id = $1', [
    fixture.elder,
  ]);
  assert.notEqual(stored.rows[0].blood_type, 'A+');
  for (const who of Object.values(room)) {
    assert.equal(who.received.filter((entry) => entry.event !== EVENTS.CONNECTION_ACK).length, 0);
  }
});

// ---------------------------------------------------------------------------
// Remaining write paths: reminder update / dose / refill / delete, hospital
// update / delete / duplicate (409), appointment update / cancel.
// ---------------------------------------------------------------------------

const mobile = () => familyToken(fixture.linked, 'mobile');

async function createMedication(overrides = {}) {
  const res = await call('POST', '/api/reminders', mobile(), {
    elder_id: fixture.elder,
    type: 'med',
    title: 'Socket lifecycle pill',
    scheduled_time: '10:00',
    remaining_pills: 6,
    ...overrides,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const reminder = res.body.reminder ?? res.body;
  created.reminders.push(reminder.reminder_id);
  return reminder;
}

function assertReminderRecipients(room, name, check) {
  for (const who of [room.elder, room.linked]) {
    const got = eventsOf(who, name);
    assert.equal(got.length, 1, `${name} for an authorized room`);
    check(got[0].payload);
  }
  for (const outsider of [room.optedOut, room.stranger]) {
    assert.equal(eventsOf(outsider, name).length, 0, `${name} must not reach outsiders`);
  }
}

test('reminder update, refill and delete emit after commit to the right rooms only', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const reminder = await createMedication();
  const room = await listeners();

  const patch = await call('PATCH', `/api/reminders/${reminder.reminder_id}`, mobile(), {
    title: 'Socket renamed pill',
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  await settle();
  assertReminderRecipients(room, EVENTS.REMINDER_SYNCED, (payload) => {
    assert.equal(payload.reminder.reminder_id, reminder.reminder_id);
    assert.equal(payload.reminder.title, 'Socket renamed pill');
  });

  for (const who of Object.values(room)) who.received.length = 0;
  const refill = await call('PATCH', `/api/reminders/${reminder.reminder_id}/refill`, mobile(), {
    remaining_pills: 30,
  });
  assert.equal(refill.status, 200, JSON.stringify(refill.body));
  await settle();
  assertReminderRecipients(room, EVENTS.REMINDER_SYNCED, (payload) => {
    assert.equal(payload.reminder.remaining_pills, 30);
  });

  for (const who of Object.values(room)) who.received.length = 0;
  const removed = await call('DELETE', `/api/reminders/${reminder.reminder_id}`, mobile());
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  await settle();
  assertReminderRecipients(room, EVENTS.REMINDER_REMOVED, (payload) => {
    assert.deepEqual(payload, { reminder_id: reminder.reminder_id, elder_id: fixture.elder });
  });
  const gone = await pool.query('SELECT 1 FROM reminder WHERE reminder_id = $1', [
    reminder.reminder_id,
  ]);
  assert.equal(gone.rowCount, 0);

  const emitted = await committedAtEmit();
  assert.ok(emitted.length >= 1);
  assert.ok(
    emitted.every((entry) => entry.committed),
    'emitted before commit'
  );
});

test('dose log: reminder_synced then low_stock_alert at five pills, both after commit', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const reminder = await createMedication({ remaining_pills: 6 });
  const room = await listeners();

  const res = await call('POST', `/api/reminders/${reminder.reminder_id}/log-dose`, elderToken(), {
    status: 'completed',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.low_stock, true);
  await settle();

  assertReminderRecipients(room, EVENTS.REMINDER_SYNCED, (payload) => {
    assert.equal(payload.reminder.remaining_pills, 5);
  });
  assertReminderRecipients(room, EVENTS.LOW_STOCK_ALERT, (payload) => {
    assert.deepEqual(payload, {
      reminder_id: reminder.reminder_id,
      title: 'Socket lifecycle pill',
      remaining_pills: 5,
    });
  });

  // The synced event must be emitted before the low-stock alert.
  const order = room.elder.received.map((entry) => entry.event);
  assert.ok(
    order.indexOf(EVENTS.REMINDER_SYNCED) < order.indexOf(EVENTS.LOW_STOCK_ALERT),
    `unexpected order: ${order.join(',')}`
  );

  const stored = await pool.query(
    `SELECT count(*)::int AS c FROM notification
     WHERE user_id = $1 AND type = 'stock' AND reference_id = $2`,
    [fixture.elder, reminder.reminder_id]
  );
  assert.equal(stored.rows[0].c, 1, 'exactly one low-stock notification row was inserted');

  const emitted = await committedAtEmit();
  assert.ok(
    emitted.every((entry) => entry.committed),
    'emitted before commit'
  );
});

test('routine reminders can be dosed live without touching stock or raising an alert', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const created_ = await call('POST', '/api/reminders', mobile(), {
    elder_id: fixture.elder,
    type: 'routine',
    title: 'Socket walk',
    scheduled_time: '17:00',
  });
  assert.equal(created_.status, 201, JSON.stringify(created_.body));
  const routine = created_.body.reminder ?? created_.body;
  created.reminders.push(routine.reminder_id);
  const room = await listeners();

  const res = await call('POST', `/api/reminders/${routine.reminder_id}/log-dose`, elderToken(), {
    status: 'completed',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.low_stock, false);
  await settle();

  assert.equal(eventsOf(room.elder, EVENTS.REMINDER_SYNCED).length, 1);
  assert.equal(eventsOf(room.elder, EVENTS.LOW_STOCK_ALERT).length, 0);
  assert.equal(eventsOf(room.linked, EVENTS.LOW_STOCK_ALERT).length, 0);
});

test('hospital update, duplicate (409) and delete', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const body = (name) => ({
    elder_id: fixture.elder,
    name,
    address: '2 Test Street, Cairo',
    phone: '0225750001',
    latitude: 30.06,
    longitude: 31.24,
  });
  const first = await call('POST', '/api/hospitals', mobile(), body('Socket Lifecycle Hospital'));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const hospitalId = first.body.hospital.hospital_id;
  created.hospitals.push(hospitalId);
  const room = await listeners();

  // Duplicate (user_id, name): 409 and nothing is emitted.
  const duplicate = await call(
    'POST',
    '/api/hospitals',
    mobile(),
    body('Socket Lifecycle Hospital')
  );
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
  await settle();
  for (const who of Object.values(room)) {
    assert.equal(eventsOf(who, EVENTS.SAVED_HOSPITALS_SYNCED).length, 0);
  }

  const update = await call('PUT', `/api/hospitals/${hospitalId}`, mobile(), {
    address: '3 Updated Street, Cairo',
  });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  await settle();
  for (const who of [room.elder, room.linked, room.optedOut]) {
    const got = eventsOf(who, EVENTS.SAVED_HOSPITALS_SYNCED);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].payload, { elder_id: fixture.elder });
  }
  assert.equal(eventsOf(room.stranger, EVENTS.SAVED_HOSPITALS_SYNCED).length, 0);
  const row = await pool.query('SELECT address FROM saved_hospital WHERE hospital_id = $1', [
    hospitalId,
  ]);
  assert.equal(row.rows[0].address, '3 Updated Street, Cairo');

  for (const who of Object.values(room)) who.received.length = 0;
  const removed = await call('DELETE', `/api/hospitals/${hospitalId}`, mobile());
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  await settle();
  for (const who of [room.elder, room.linked, room.optedOut]) {
    assert.equal(eventsOf(who, EVENTS.SAVED_HOSPITALS_SYNCED).length, 1);
  }
  const gone = await pool.query('SELECT 1 FROM saved_hospital WHERE hospital_id = $1', [
    hospitalId,
  ]);
  assert.equal(gone.rowCount, 0);
});

test('appointment update and cancel emit flat visit_plan_synced payloads after commit', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const scheduledAt = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
  const made = await call('POST', '/api/appointments', mobile(), {
    elder_id: fixture.elder,
    doctor_name: 'Dr Lifecycle',
    scheduled_at: scheduledAt,
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const appointment = made.body.appointment ?? made.body;
  created.appointments.push(appointment.appointment_id);
  const room = await listeners();

  const patch = await call('PATCH', `/api/appointments/${appointment.appointment_id}`, mobile(), {
    doctor_name: 'Dr Renamed',
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  await settle();
  for (const who of [room.elder, room.linked, room.optedOut]) {
    const got = eventsOf(who, EVENTS.VISIT_PLAN_SYNCED);
    assert.equal(got.length, 1);
    assert.equal(got[0].payload.appointment_id, appointment.appointment_id);
    assert.equal(got[0].payload.doctor_name, 'Dr Renamed');
    assert.equal(got[0].payload.user_id, fixture.elder);
  }
  assert.equal(eventsOf(room.stranger, EVENTS.VISIT_PLAN_SYNCED).length, 0);

  for (const who of Object.values(room)) who.received.length = 0;
  const cancel = await call(
    'PATCH',
    `/api/appointments/${appointment.appointment_id}/cancel`,
    mobile()
  );
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  await settle();
  const cancelled = cancel.body.appointment ?? cancel.body;
  for (const who of [room.elder, room.linked, room.optedOut]) {
    const got = eventsOf(who, EVENTS.VISIT_PLAN_SYNCED);
    assert.equal(got.length, 1);
    assert.equal(got[0].payload.status, cancelled.status);
    assert.notEqual(got[0].payload.status, appointment.status);
  }

  const stored = await pool.query('SELECT status FROM visit_plan WHERE appointment_id = $1', [
    appointment.appointment_id,
  ]);
  assert.equal(stored.rows[0].status, cancelled.status);

  const emitted = await committedAtEmit();
  assert.ok(
    emitted.every((entry) => entry.committed),
    'emitted before commit'
  );
});

// ---------------------------------------------------------------------------
// Hospital specialty filter and the appointment upcoming/past split, against
// real rows of the temporary elder.
// ---------------------------------------------------------------------------

test('hospital search: the specialty filter matches case-insensitively and excludes the rest', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const make = async (name, specialties) => {
    const res = await call('POST', '/api/hospitals', mobile(), {
      elder_id: fixture.elder,
      name,
      address: `${name} Street, Cairo`,
      phone: '0225750002',
      latitude: 30.05,
      longitude: 31.23,
      specialties,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    created.hospitals.push(res.body.hospital.hospital_id);
    return res.body.hospital.hospital_id;
  };

  const heart = await make('Socket Heart Clinic', ['Cardiology', 'Internal Medicine']);
  const brain = await make('Socket Brain Clinic', ['Neurology']);
  const plain = await make('Socket General Clinic', []);

  const search = async (query) => {
    const res = await call(
      'GET',
      `/api/hospitals/saved?elder_id=${fixture.elder}&${query}`,
      elderToken()
    );
    assert.equal(res.status, 200, `${query}: ${JSON.stringify(res.body)}`);
    return res.body.saved_hospitals.map((hospital) => hospital.hospital_id);
  };

  assert.deepEqual(await search('specialty=Cardiology'), [heart]);
  assert.deepEqual(await search('specialty=cardiology'), [heart], 'case-insensitive');
  assert.deepEqual(await search('specialty=%20CARDIOLOGY%20'), [heart], 'trimmed');
  assert.deepEqual(await search('specialty=Internal%20Medicine'), [heart], 'second specialty');
  assert.deepEqual(await search('specialty=Neurology'), [brain]);
  assert.deepEqual(await search('specialty=Dermatology'), [], 'no hospital offers it');
  assert.deepEqual(await search('specialty=Cardio'), [], 'exact name, not a prefix');

  // Combined with q: the intersection only.
  assert.deepEqual(await search('specialty=Cardiology&q=Heart'), [heart]);
  assert.deepEqual(await search('specialty=Cardiology&q=Brain'), []);

  // Without the filter all three clinics are returned, ordered by name.
  assert.deepEqual(await search('q=Clinic'), [brain, plain, heart]);

  // The filter is applied per elder: the unrelated caregiver cannot read it.
  const stranger = await call(
    'GET',
    `/api/hospitals/saved?elder_id=${fixture.elder}&specialty=Cardiology`,
    familyToken(fixture.stranger, 'mobile')
  );
  assert.equal(stranger.status, 403);

  // Malformed filters are rejected, not ignored.
  for (const bad of ['specialty=', 'specialty=%20', 'specialty=a&specialty=b']) {
    const res = await call(
      'GET',
      `/api/hospitals/saved?elder_id=${fixture.elder}&${bad}`,
      elderToken()
    );
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.error.code, 'INVALID_HOSPITAL_DATA', bad);
  }
});

test('appointments list: upcoming and past split on real rows', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const day = 24 * 3600 * 1000;
  const at = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();

  const make = async (doctor, scheduledAt) => {
    const res = await call('POST', '/api/appointments', mobile(), {
      elder_id: fixture.elder,
      doctor_name: doctor,
      scheduled_at: scheduledAt,
    });
    return res;
  };

  const future = await make('Dr Split Future', at(3 * day));
  assert.equal(future.status, 201, JSON.stringify(future.body));
  const futureId = (future.body.appointment ?? future.body).appointment_id;
  created.appointments.push(futureId);

  const soon = await make('Dr Split Soon', at(60 * 1000));
  assert.equal(soon.status, 201, JSON.stringify(soon.body));
  const soonId = (soon.body.appointment ?? soon.body).appointment_id;
  created.appointments.push(soonId);

  const cancelled = await make('Dr Split Cancelled', at(5 * day));
  assert.equal(cancelled.status, 201, JSON.stringify(cancelled.body));
  const cancelledId = (cancelled.body.appointment ?? cancelled.body).appointment_id;
  created.appointments.push(cancelledId);
  const cancel = await call('PATCH', `/api/appointments/${cancelledId}/cancel`, mobile());
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));

  // A visit whose time has already passed (inserted directly: the API does not
  // accept past dates to create) and a completed one in the future.
  const past = await pool.query(
    `INSERT INTO visit_plan (user_id, doctor_name, scheduled_at, status, created_by_caregiver_id)
     VALUES ($1, 'Dr Split Past', now() - interval '2 days', 'upcoming', $2)
     RETURNING appointment_id`,
    [fixture.elder, fixture.linked]
  );
  const pastId = past.rows[0].appointment_id;
  created.appointments.push(pastId);

  const completed = await pool.query(
    `INSERT INTO visit_plan (user_id, doctor_name, scheduled_at, status, created_by_caregiver_id)
     VALUES ($1, 'Dr Split Completed', now() + interval '4 days', 'completed', $2)
     RETURNING appointment_id`,
    [fixture.elder, fixture.linked]
  );
  const completedId = completed.rows[0].appointment_id;
  created.appointments.push(completedId);

  const res = await call('GET', `/api/appointments?elder_id=${fixture.elder}`, elderToken());
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const upcomingIds = res.body.upcoming.map((appointment) => appointment.appointment_id);
  const pastIds = res.body.past.map((appointment) => appointment.appointment_id);

  assert.ok(upcomingIds.includes(futureId), 'future upcoming visit');
  assert.ok(upcomingIds.includes(soonId), 'a visit one minute ahead is still upcoming');
  for (const id of [cancelledId, pastId, completedId]) {
    assert.ok(!upcomingIds.includes(id), `${id} must not be upcoming`);
    assert.ok(pastIds.includes(id), `${id} must be in past`);
  }
  assert.ok(!pastIds.includes(futureId) && !pastIds.includes(soonId));

  // Every id appears exactly once across the two lists, upcoming ascending.
  const everything = [...upcomingIds, ...pastIds];
  assert.equal(new Set(everything).size, everything.length);
  const times = res.body.upcoming.map((appointment) => Date.parse(appointment.scheduled_at));
  assert.deepEqual(
    times,
    [...times].sort((a, b) => a - b)
  );
});

test('elder_status_update: dose log reaches the elder and med-sharing caregivers, after commit', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  const reminder = await createMedication({ remaining_pills: 8 });
  const room = await listeners();

  // A caregiver logging the dose does not produce a status update.
  const byCaregiver = await call(
    'POST',
    `/api/reminders/${reminder.reminder_id}/log-dose`,
    mobile(),
    { status: 'skipped' }
  );
  assert.equal(byCaregiver.status, 200, JSON.stringify(byCaregiver.body));
  await settle();
  for (const who of Object.values(room)) {
    assert.equal(eventsOf(who, EVENTS.ELDER_STATUS_UPDATE).length, 0);
  }

  const res = await call('POST', `/api/reminders/${reminder.reminder_id}/log-dose`, elderToken(), {
    status: 'completed',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await settle();

  const row = await pool.query('SELECT completed_at FROM reminder WHERE reminder_id = $1', [
    reminder.reminder_id,
  ]);
  const expected = {
    elder_id: fixture.elder,
    status: 'took_medicine',
    mood: null,
    updated_at: row.rows[0].completed_at.toISOString(),
  };
  for (const who of [room.elder, room.linked]) {
    const got = eventsOf(who, EVENTS.ELDER_STATUS_UPDATE);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].payload, expected);
  }
  for (const outsider of [room.optedOut, room.stranger]) {
    assert.equal(eventsOf(outsider, EVENTS.ELDER_STATUS_UPDATE).length, 0);
  }

  const emitted = await committedAtEmit();
  assert.ok(
    emitted.every((entry) => entry.committed),
    'emitted before commit'
  );
});

test('elder_status_update: home address reaches the elder and share_location caregivers only', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  await pool.query(
    `UPDATE elder_caregiver_link SET share_location = (caregiver_id = $2)
     WHERE user_id = $1`,
    [fixture.elder, fixture.linked]
  );
  const room = await listeners();

  // Family Web cannot change the address, and a refused update emits nothing.
  const refused = await call(
    'PUT',
    `/api/elders/${fixture.elder}/home-address`,
    familyToken(fixture.linked, 'web'),
    { home_address: 'Not allowed' }
  );
  assert.equal(refused.status, 403);
  const invalid = await call('PUT', `/api/elders/${fixture.elder}/home-address`, elderToken(), {});
  assert.equal(invalid.status, 400);
  await settle();
  for (const who of Object.values(room)) {
    assert.equal(eventsOf(who, EVENTS.ELDER_STATUS_UPDATE).length, 0);
  }

  const before = Date.now();
  const res = await call('PUT', `/api/elders/${fixture.elder}/home-address`, elderToken(), {
    home_address: '14 Socket St',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await settle();

  for (const who of [room.elder, room.linked]) {
    const got = eventsOf(who, EVENTS.ELDER_STATUS_UPDATE);
    assert.equal(got.length, 1);
    const { updated_at, ...rest } = got[0].payload;
    assert.deepEqual(rest, {
      elder_id: fixture.elder,
      status: 'address_updated',
      mood: null,
    });
    assert.ok(Date.parse(updated_at) >= before - 1000 && Date.parse(updated_at) <= Date.now());
  }
  for (const outsider of [room.optedOut, room.stranger]) {
    assert.equal(eventsOf(outsider, EVENTS.ELDER_STATUS_UPDATE).length, 0);
  }

  // An approved caregiver's update is saved but is not announced.
  const byCaregiver = await call('PUT', `/api/elders/${fixture.elder}/home-address`, mobile(), {
    home_address: '15 Caregiver St',
  });
  assert.equal(byCaregiver.status, 200, JSON.stringify(byCaregiver.body));
  await settle();
  for (const who of Object.values(room)) {
    assert.equal(
      eventsOf(who, EVENTS.ELDER_STATUS_UPDATE).length,
      who === room.elder || who === room.linked ? 1 : 0
    );
  }

  const emitted = await committedAtEmit();
  assert.ok(
    emitted.every((entry) => entry.committed),
    'emitted before commit'
  );
});

test('home address PUT: live authorization matrix, partial updates and invalid input', async (t) => {
  if (!dbReady) return t.skip('database unavailable');
  await pool.query(
    `UPDATE elder_caregiver_link SET share_location = (caregiver_id = $2)
     WHERE user_id = $1`,
    [fixture.elder, fixture.linked]
  );
  const url = `/api/elders/${fixture.elder}/home-address`;
  const stored = async () =>
    (
      await pool.query(
        'SELECT home_address, home_latitude, home_longitude FROM elder_user WHERE user_id = $1',
        [fixture.elder]
      )
    ).rows[0];

  // Web, unlinked, and no-consent callers are refused and change nothing.
  const refusals = [
    [familyToken(fixture.linked, 'web'), 'WEB_PORTAL_READ_ONLY'],
    [familyToken(fixture.stranger, 'mobile'), 'FORBIDDEN'],
    [familyToken(fixture.optedOut, 'mobile'), 'FORBIDDEN'],
  ];
  for (const [token, code] of refusals) {
    const res = await call('PUT', url, token, { home_address: 'Refused' });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.error.code, code);
  }
  assert.notEqual((await stored()).home_address, 'Refused');

  // An unapproved link is also refused.
  await pool.query(
    `UPDATE elder_caregiver_link SET consent_status = 'pending'
     WHERE user_id = $1 AND caregiver_id = $2`,
    [fixture.elder, fixture.linked]
  );
  const pending = await call('PUT', url, familyToken(fixture.linked, 'mobile'), {
    home_address: 'Refused',
  });
  assert.equal(pending.status, 403);
  await pool.query(
    `UPDATE elder_caregiver_link SET consent_status = 'approved'
     WHERE user_id = $1 AND caregiver_id = $2`,
    [fixture.elder, fixture.linked]
  );

  // Another elder cannot write this elder's address.
  const otherElder = tokens.issueAccess({
    user_id: fixture.stranger,
    role: 'elder',
    phone: '+201000000003',
  });
  assert.equal((await call('PUT', url, otherElder, { home_address: 'Refused' })).status, 403);

  // An approved mobile caregiver with share_location may write; a body elder_id is ignored.
  const full = await call('PUT', url, familyToken(fixture.linked, 'mobile'), {
    elder_id: fixture.stranger,
    home_address: '1 Live St',
    home_latitude: 30.1,
    home_longitude: 31.2,
  });
  assert.equal(full.status, 200, JSON.stringify(full.body));
  assert.deepEqual(await stored(), {
    home_address: '1 Live St',
    home_latitude: 30.1,
    home_longitude: 31.2,
  });

  // Partial updates keep the omitted fields.
  assert.equal((await call('PUT', url, elderToken(), { home_address: '2 Live St' })).status, 200);
  assert.deepEqual(await stored(), {
    home_address: '2 Live St',
    home_latitude: 30.1,
    home_longitude: 31.2,
  });
  const coords = { home_latitude: 29.5, home_longitude: 32.5 };
  assert.equal((await call('PUT', url, elderToken(), coords)).status, 200);
  assert.deepEqual(await stored(), { home_address: '2 Live St', ...coords });

  // Invalid numbers are rejected before any write.
  const bad = [
    { home_latitude: 'NaN', home_longitude: 31 },
    { home_latitude: 'Infinity', home_longitude: 31 },
    { home_latitude: 91, home_longitude: 31 },
    { home_latitude: 30, home_longitude: -181 },
    { home_latitude: 30 },
  ];
  for (const body of bad) {
    const res = await call('PUT', url, elderToken(), body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(await stored(), { home_address: '2 Live St', ...coords });
});

test('cross-elder writes: a caregiver linked to elder A cannot touch elder B appointments or hospitals', async (t) => {
  if (!dbReady) return t.skip('database unavailable');

  // Elder B is owned by nobody the caller is linked to. The caller (fixture.linked)
  // has an approved link to elder A (fixture.elder) only.
  const elderB = (
    await pool.query(
      `INSERT INTO elder_user (name, phone, password_hash, pairing_code, is_verified)
       VALUES ('Cross Elder B', $1, 'x', $2, true) RETURNING user_id`,
      [`+2010${digits(8)}`, digits(6)]
    )
  ).rows[0].user_id;

  try {
    const hospital = (
      await pool.query(
        `INSERT INTO saved_hospital
           (user_id, created_by_caregiver_id, name, address, phone, latitude, longitude)
         VALUES ($1, $2, 'B Hospital', '9 B Street', '0225750001', 30.1, 31.2) RETURNING *`,
        [elderB, fixture.stranger]
      )
    ).rows[0];
    const appointment = (
      await pool.query(
        `INSERT INTO visit_plan
           (user_id, created_by_caregiver_id, doctor_name, scheduled_at, reminder_enabled)
         VALUES ($1, $2, 'Dr B', now() + interval '7 days', true) RETURNING *`,
        [elderB, fixture.stranger]
      )
    ).rows[0];

    const snapshot = async () => ({
      hospital: (
        await pool.query('SELECT * FROM saved_hospital WHERE hospital_id = $1', [
          hospital.hospital_id,
        ])
      ).rows,
      appointment: (
        await pool.query('SELECT * FROM visit_plan WHERE appointment_id = $1', [
          appointment.appointment_id,
        ])
      ).rows,
    });
    const before = await snapshot();
    assert.equal(before.hospital.length, 1);
    assert.equal(before.appointment.length, 1);

    const room = await listeners();
    const elderBSocket = await connect(
      tokens.issueAccess({ user_id: elderB, role: 'elder', phone: '+201000000009' })
    );
    const token = familyToken(fixture.linked, 'mobile');
    const requests = [
      ['PATCH', `/api/appointments/${appointment.appointment_id}`, { doctor_name: 'Hijacked' }],
      ['PATCH', `/api/appointments/${appointment.appointment_id}/cancel`, undefined],
      ['PUT', `/api/hospitals/${hospital.hospital_id}`, { name: 'Hijacked' }],
      ['DELETE', `/api/hospitals/${hospital.hospital_id}`, undefined],
    ];

    for (const [method, path, body] of requests) {
      const res = await call(method, path, token, body);
      assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, 'FORBIDDEN', `${method} ${path}`);
      // The refusal never describes elder B's record.
      const text = JSON.stringify(res.body);
      for (const secret of ['B Hospital', 'Dr B', '9 B Street', elderB]) {
        assert.equal(text.includes(secret), false, `${method} ${path} leaked ${secret}`);
      }
    }

    // Elder B's rows are byte-for-byte unchanged and nothing was announced.
    assert.deepEqual(await snapshot(), before);
    await settle();
    for (const who of [...Object.values(room), elderBSocket]) {
      assert.equal(eventsOf(who, EVENTS.VISIT_PLAN_SYNCED).length, 0);
      assert.equal(eventsOf(who, EVENTS.SAVED_HOSPITALS_SYNCED).length, 0);
    }
  } finally {
    await pool.query('DELETE FROM visit_plan WHERE user_id = $1', [elderB]);
    await pool.query('DELETE FROM saved_hospital WHERE user_id = $1', [elderB]);
    await pool.query('DELETE FROM elder_user WHERE user_id = $1', [elderB]);
  }
});
