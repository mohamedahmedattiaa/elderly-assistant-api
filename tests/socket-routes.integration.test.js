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
      const r = await pool.query('SELECT 1 FROM daily_checkin WHERE user_id = $1', [
        payload.elder_id,
      ]);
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
