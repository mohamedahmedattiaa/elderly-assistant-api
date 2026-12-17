// Live-service checks for DEMO-3. They run the real SQL against Postgres and
// the real idempotency store against Redis, and skip themselves when either
// service (or the seeded data) is unavailable, so `npm test` stays green
// without infrastructure.
//
// Safety: only SELECTs plus a dose-log transaction that is always rolled back.
// The one write is a short-lived Idempotency-Key record in Redis (24h TTL).
import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { pool } from '../src/infra/db.js';
import { redis, connectRedis } from '../src/infra/redis.js';
import { createApp } from '../src/app.js';
import { createJwtTokenProvider } from '../src/infra/jwt.js';
import { createRemindersService } from '../src/features/reminders/reminders-service.js';
import { createLocationsRepository } from '../src/features/locations/locations-repository.js';
import { createLocationsService } from '../src/features/locations/locations-service.js';
import { createNotificationsRepository } from '../src/features/notifications/notifications-repository.js';
import { createNotificationsService } from '../src/features/notifications/notifications-service.js';
import { createMedicalCardRepository } from '../src/features/medical-card/medical-card-repository.js';
import { createMedicalCardService } from '../src/features/medical-card/medical-card-service.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { errorHandler } from '../src/middleware/error-handler.js';

let dbReady = false;
let redisReady = false;
let elder = null;
let server;
let baseUrl;
let token;
const previousSecret = process.env.JWT_SECRET;

before(async () => {
  try {
    const result = await Promise.race([
      pool.query('SELECT user_id FROM elder_user ORDER BY created_at LIMIT 1'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('db timeout')), 3000)),
    ]);
    elder = result.rows[0] ?? null;
    dbReady = Boolean(elder);
  } catch {
    dbReady = false;
  }

  try {
    await Promise.race([
      connectRedis(redis).then(() => redis.ping()),
      new Promise((_, reject) => setTimeout(() => reject(new Error('redis timeout')), 3000)),
    ]);
    redisReady = true;
  } catch {
    redisReady = false;
  }

  if (dbReady) {
    const secret = 'demo3-integration-secret-123456';
    process.env.JWT_SECRET = secret;
    const tokens = createJwtTokenProvider({
      accessSecret: secret,
      refreshSecret: 'demo3-integration-refresh-123456',
    });
    token = tokens.issueAccess({
      user_id: elder.user_id,
      role: 'elder',
      phone: '+201000000001',
    });
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  await pool.end().catch(() => {});
  if (redisReady) await redis.quit().catch(() => {});
  else redis.disconnect();
});

const get = async (path) => {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return response;
};

test('[postgres] medical-card GET returns the flat contract from real SQL', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');
  const response = await get(`/api/elders/${elder.user_id}/medical-card`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.elder_id, elder.user_id);
  for (const key of [
    'blood_type',
    'allergies',
    'chronic_conditions',
    'doctor_name',
    'doctor_specialty',
    'doctor_phone',
    'emergency_notes',
    'updated_at',
    'updated_by_name',
  ]) {
    assert.ok(Object.hasOwn(body, key), `missing ${key}`);
  }
  assert.ok(body.allergies.every((a) => typeof a === 'string'));
  assert.ok(body.chronic_conditions.every((c) => typeof c === 'string'));
});

test('[postgres] weekly report JSON and PDF run against the real schema', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const json = await get(`/api/elders/${elder.user_id}/weekly-report`);
  assert.equal(json.status, 200);
  const report = await json.json();
  for (const key of [
    'elder_id',
    'adherence_percent',
    'delta_vs_last_week_percent',
    'daily_adherence',
    'hydration_cups_avg',
    'hydration_cups_goal',
    'active_movement_days',
    'pdf_download_url',
  ]) {
    assert.ok(Object.hasOwn(report, key), `missing ${key}`);
  }
  assert.equal(report.daily_adherence.length, 7);

  const pdf = await get(`/api/elders/${elder.user_id}/weekly-report/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
});

test('[postgres] hospitals, appointments, notifications and reminders reads execute', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');
  const id = elder.user_id;

  const hospitals = await get(`/api/hospitals/saved?elder_id=${id}&lat=30.05&lng=31.24&q=a`);
  assert.equal(hospitals.status, 200);
  const hospitalBody = await hospitals.json();
  assert.ok(Array.isArray(hospitalBody.saved_hospitals));
  const distances = hospitalBody.saved_hospitals.map((h) => h.distance_km);
  assert.deepEqual(
    distances,
    [...distances].sort((a, b) => a - b),
    'distance ranking is ascending'
  );

  const appointments = await get(`/api/appointments?elder_id=${id}`);
  assert.equal(appointments.status, 200);
  const appointmentBody = await appointments.json();
  assert.ok(Array.isArray(appointmentBody.upcoming));
  assert.ok(Array.isArray(appointmentBody.past));

  for (const category of ['all', 'meds', 'sos', 'daily']) {
    const response = await get(`/api/notifications?elder_id=${id}&category=${category}`);
    assert.equal(response.status, 200, category);
    assert.ok(Array.isArray((await response.json()).notifications));
  }
  const badCategory = await get(`/api/notifications?elder_id=${id}&category=nope`);
  assert.equal(badCategory.status, 400);

  const reminders = await get(`/api/reminders?elder_id=${id}`);
  assert.equal(reminders.status, 200);
  assert.ok(Array.isArray((await reminders.json()).reminders));
});

test('[postgres] dose logging adjusts stock and low-stock notification in a rolled-back transaction', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const { rows } = await pool.query(
    `SELECT * FROM reminder
     WHERE user_id = $1 AND type = 'med' AND status = 'pending'
       AND remaining_pills IS NOT NULL AND remaining_pills > 0
     LIMIT 1`,
    [elder.user_id]
  );
  if (!rows.length) return t.skip('no pending medication with stock in seed');
  const before = rows[0];

  const ROLLBACK = Symbol('rollback');
  const service = createRemindersService({
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        // Count notifications created inside the transaction, then undo all.
        const count = await client.query(
          'SELECT COUNT(*)::int AS n FROM notification WHERE user_id = $1',
          [elder.user_id]
        );
        result.notificationCount = count.rows[0].n;
        throw Object.assign(new Error('rollback'), { [ROLLBACK]: result });
      } catch (error) {
        await client.query('ROLLBACK');
        if (error[ROLLBACK]) return error[ROLLBACK];
        throw error;
      } finally {
        client.release();
      }
    },
  });

  const baseline = await pool.query(
    'SELECT COUNT(*)::int AS n FROM notification WHERE user_id = $1',
    [elder.user_id]
  );

  const result = await service.logDose(
    before.reminder_id,
    elder.user_id,
    'completed',
    elder.user_id,
    'elder'
  );

  assert.equal(result.reminder.status, 'completed');
  assert.equal(result.reminder.remaining_pills, before.remaining_pills - 1);
  assert.equal(result.reminder.logged_by, 'elder');
  if (result.reminder.remaining_pills <= 5) {
    assert.equal(result.lowStock, true);
    assert.equal(result.notificationCount, baseline.rows[0].n + 1);
  }

  // Nothing persisted.
  const after = await pool.query(
    'SELECT status, remaining_pills FROM reminder WHERE reminder_id = $1',
    [before.reminder_id]
  );
  assert.equal(after.rows[0].status, before.status);
  assert.equal(after.rows[0].remaining_pills, before.remaining_pills);
});

test('[postgres] routine reminder with stock logs a dose without touching stock (rolled back)', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO reminder (user_id, type, title, scheduled_time, repeat_pattern, remaining_pills, status)
       VALUES ($1, 'routine', 'Temporary routine', '08:00', 'daily', 3, 'pending')
       RETURNING reminder_id`,
      [elder.user_id]
    );
    const notificationsBefore = await client.query(
      'SELECT COUNT(*)::int AS n FROM notification WHERE user_id = $1',
      [elder.user_id]
    );
    const service = createRemindersService({ transaction: async (fn) => fn(client) });
    const result = await service.logDose(
      rows[0].reminder_id,
      elder.user_id,
      'completed',
      elder.user_id,
      'elder'
    );
    assert.equal(result.reminder.status, 'completed');
    assert.equal(result.reminder.remaining_pills, 3);
    assert.equal(result.lowStock, false);
    const notificationsAfter = await client.query(
      'SELECT COUNT(*)::int AS n FROM notification WHERE user_id = $1',
      [elder.user_id]
    );
    assert.equal(notificationsAfter.rows[0].n, notificationsBefore.rows[0].n);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('[postgres] client_type gate: web is refused first; mobile and legacy reach real consent', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const { rows } = await pool.query(
    `SELECT caregiver_id, user_id FROM elder_caregiver_link
     WHERE consent_status = 'approved' LIMIT 1`
  );
  if (!rows.length) return t.skip('no approved caregiver link in seed');
  const link = rows[0];

  const tokens = createJwtTokenProvider({
    accessSecret: process.env.JWT_SECRET,
    refreshSecret: 'demo3-integration-refresh-123456',
  });
  const as = (id, clientType) =>
    tokens.issueAccess({
      user_id: id,
      role: 'family',
      phone: '+201000000009',
      client_type: clientType,
    });
  const send = async (method, path, bearer, body) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, code: (await response.json()).error?.code };
  };
  // Both requests below are refused before any INSERT/UPDATE, so nothing changes.
  const putCard = (bearer) => send('PUT', `/api/elders/${link.user_id}/medical-card`, bearer, {});
  const postHospital = (bearer) =>
    send('POST', '/api/hospitals', bearer, { user_id: link.user_id });

  const stranger = crypto.randomUUID();
  // Web is refused by the gate even for a linked caregiver, before any consent lookup.
  for (const request of [putCard, postHospital]) {
    assert.deepEqual(await request(as(link.caregiver_id, 'web')), {
      status: 403,
      code: 'WEB_PORTAL_READ_ONLY',
    });
    assert.equal((await request(as(stranger, 'web'))).code, 'WEB_PORTAL_READ_ONLY');
  }
  // The location log is gated too: a web caregiver is refused before consent, while
  // an unlinked mobile caregiver reaches the real share_location consent SQL (403).
  const logLocation = (bearer) =>
    send('POST', '/api/locations/log', bearer, {
      user_id: link.user_id,
      lat: 30.05,
      lng: 31.23,
      context: 'hospital_search',
    });
  assert.deepEqual(await logLocation(as(stranger, 'web')), {
    status: 403,
    code: 'WEB_PORTAL_READ_ONLY',
  });
  assert.deepEqual(await logLocation(as(stranger, 'mobile')), { status: 403, code: 'FORBIDDEN' });

  // Mobile and legacy (no claim) tokens pass the gate and reach the real consent SQL.
  for (const clientType of ['mobile', undefined]) {
    const refused = await postHospital(as(stranger, clientType));
    assert.deepEqual(refused, { status: 403, code: 'FORBIDDEN' });
    const linked = await postHospital(as(link.caregiver_id, clientType));
    assert.notEqual(linked.code, 'WEB_PORTAL_READ_ONLY');
    assert.ok(linked.status >= 400, 'incomplete body is rejected, no hospital created');
    // An empty body is a validation error: past the gate and consent, no write.
    assert.equal((await putCard(as(link.caregiver_id, clientType))).code, 'VALIDATION_ERROR');
  }
});

test('[postgres] medical card PUT runs the real SQL inside a rolled-back transaction', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const { rows } = await pool.query(
    `SELECT caregiver_id, user_id FROM elder_caregiver_link
     WHERE consent_status = 'approved' LIMIT 1`
  );
  if (!rows.length) return t.skip('no approved caregiver link in seed');
  const link = rows[0];

  const snapshot = async (run) => ({
    elder: (
      await run(
        `SELECT blood_type, emergency_notes, medical_updated_at, medical_updated_by
         FROM elder_user WHERE user_id = $1`,
        [link.user_id]
      )
    ).rows,
    allergies: (
      await run(
        `SELECT allergy_name, severity FROM elder_allergy WHERE user_id = $1 ORDER BY allergy_name`,
        [link.user_id]
      )
    ).rows,
    conditions: (
      await run(
        `SELECT condition_name FROM elder_chronic_condition WHERE user_id = $1 ORDER BY condition_name`,
        [link.user_id]
      )
    ).rows,
    doctors: (
      await run(
        `SELECT doctor_name, doctor_phone, is_primary FROM treating_doctor
         WHERE user_id = $1 ORDER BY doctor_phone`,
        [link.user_id]
      )
    ).rows,
  });
  const before = await snapshot((sql, params) => pool.query(sql, params));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, params) => client.query(sql, params);
    const service = createMedicalCardService({
      repo: createMedicalCardRepository({ query: run }),
      transaction: async (fn) => fn(client),
    });
    const body = {
      blood_type: 'AB-',
      allergies: [
        'Penicillin',
        { name: 'dust', severity: 'low' },
        { name: 'DUST', severity: 'high' },
      ],
      chronic_conditions: ['Asthma', 'asthma'],
      doctor_name: 'Dr Rollback',
      doctor_specialty: 'GP',
      doctor_phone: '+20 100 000 0000',
      emergency_notes: 'temporary note',
    };

    const card = await service.updateMedicalCard(link.user_id, link.caregiver_id, body);
    assert.equal(card.blood_type, 'AB-');
    assert.deepEqual([...card.allergies].sort(), ['DUST', 'Penicillin']);
    assert.deepEqual(card.chronic_conditions, ['asthma']);
    assert.equal(card.doctor_name, 'Dr Rollback');
    assert.equal(card.emergency_notes, 'temporary note');
    assert.ok(card.updated_by_name, 'audit name comes from the caregiver row');

    const inside = await snapshot(run);
    assert.deepEqual(inside.allergies, [
      { allergy_name: 'DUST', severity: 'high' },
      { allergy_name: 'Penicillin', severity: 'mod' },
    ]);

    // A second update with the same doctor phone upserts; exactly one primary remains.
    await service.updateMedicalCard(link.user_id, link.caregiver_id, {
      doctor_name: 'Dr Rollback Renamed',
      doctor_specialty: 'GP',
      doctor_phone: '+20 100 000 0000',
    });
    const doctors = (await snapshot(run)).doctors;
    assert.equal(doctors.filter((d) => d.is_primary).length, 1);
    assert.equal(doctors.filter((d) => d.doctor_phone === '+20 100 000 0000').length, 1);

    // [] clears allergies and conditions.
    const cleared = await service.updateMedicalCard(link.user_id, link.caregiver_id, {
      allergies: [],
      chronic_conditions: [],
    });
    assert.deepEqual(cleared.allergies, []);
    assert.deepEqual(cleared.chronic_conditions, []);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }

  assert.deepEqual(await snapshot((sql, params) => pool.query(sql, params)), before);
});

test('[postgres] home address GET shape and partial PUT run real SQL (rolled back)', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const run = async (client, sql, params) => client.query(sql, params);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const service = createLocationsService({
      repo: createLocationsRepository({ query: (sql, params) => run(client, sql, params) }),
    });
    const original = (await service.getHomeAddress(elder.user_id)).home;
    assert.deepEqual(Object.keys(original), [
      'user_id',
      'home_address',
      'home_latitude',
      'home_longitude',
    ]);

    // Address only: coordinates untouched.
    const addressOnly = await service.updateHomeAddress(elder.user_id, { home_address: 'Temp St' });
    assert.equal(addressOnly.home.home_address, 'Temp St');
    assert.equal(addressOnly.home.home_latitude, original.home_latitude);
    assert.equal(addressOnly.home.home_longitude, original.home_longitude);

    // Coordinates only: address untouched.
    const coordinates = await service.updateHomeAddress(elder.user_id, {
      home_latitude: 30.5,
      home_longitude: 31.5,
    });
    assert.equal(coordinates.home.home_address, 'Temp St');
    assert.equal(coordinates.home.home_latitude, 30.5);
    assert.equal(coordinates.home.home_longitude, 31.5);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }

  const after = (
    await pool.query(
      'SELECT home_address, home_latitude, home_longitude FROM elder_user WHERE user_id = $1',
      [elder.user_id]
    )
  ).rows[0];
  assert.equal(after.home_address === 'Temp St', false, 'nothing was persisted');
});

test('[postgres] caregiver notification isolation: two caregivers and one elder (rolled back)', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, params) => client.query(sql, params);
    const service = createNotificationsService({
      repo: createNotificationsRepository({ query: run }),
    });

    const caregiver = async (phone) =>
      (
        await run(`INSERT INTO caregiver (name, phone) VALUES ($1, $2) RETURNING caregiver_id`, [
          `Temp ${phone}`,
          phone,
        ])
      ).rows[0].caregiver_id;
    const a = await caregiver('+201099990001');
    const b = await caregiver('+201099990002');

    const insert = async (caregiverId, type) =>
      (
        await run(
          `INSERT INTO notification (user_id, caregiver_id, type, content)
           VALUES ($1, $2, $3, 'isolation test') RETURNING notification_id`,
          [elder.user_id, caregiverId, type]
        )
      ).rows[0].notification_id;
    const wide = await insert(null, 'stock');
    const forA = await insert(a, 'sos');
    const forB = await insert(b, 'sos');
    const mine = new Set([wide, forA, forB]);

    const ids = (result) =>
      result.notifications
        .map((row) => row.notification_id)
        .filter((id) => mine.has(id))
        .sort();
    const status = async () =>
      Object.fromEntries(
        (
          await run(
            `SELECT notification_id, status FROM notification WHERE notification_id = ANY($1::uuid[])`,
            [[...mine]]
          )
        ).rows.map((row) => [row.notification_id, row.status])
      );

    const actorA = { role: 'family', user_id: a };
    const actorB = { role: 'family', user_id: b };
    const elderActor = { role: 'elder', user_id: elder.user_id };

    // Listing: a caregiver sees elder-wide rows and their own, never another caregiver's.
    assert.deepEqual(
      ids(await service.listNotifications(elder.user_id, 'all', actorA)),
      [wide, forA].sort()
    );
    assert.deepEqual(
      ids(await service.listNotifications(elder.user_id, 'all', actorB)),
      [wide, forB].sort()
    );
    // The elder's own listing is unchanged: everything for the elder.
    assert.deepEqual(
      ids(await service.listNotifications(elder.user_id, 'all', elderActor)),
      [wide, forA, forB].sort()
    );
    assert.deepEqual(ids(await service.listNotifications(elder.user_id, 'sos', actorA)), [forA]);

    // Caregiver A marking all read touches only A's own row.
    assert.equal((await service.markAllRead(elder.user_id, actorA)).updated_count, 1);
    assert.deepEqual(await status(), { [wide]: 'unread', [forA]: 'read', [forB]: 'unread' });

    // Caregiver B cannot affect A's rows or the elder-wide row.
    assert.equal((await service.markAllRead(elder.user_id, actorB)).updated_count, 1);
    assert.deepEqual(await status(), { [wide]: 'unread', [forA]: 'read', [forB]: 'read' });

    // The elder marks only elder-wide rows; caregiver-addressed rows are untouched.
    await run(`UPDATE notification SET status = 'unread' WHERE notification_id = ANY($1::uuid[])`, [
      [forA, forB],
    ]);
    assert.equal((await service.markAllRead(elder.user_id, elderActor)).updated_count >= 1, true);
    assert.deepEqual(await status(), { [wide]: 'read', [forA]: 'unread', [forB]: 'unread' });
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }

  const leftover = await pool.query(`SELECT 1 FROM notification WHERE content = 'isolation test'`);
  assert.equal(leftover.rowCount, 0, 'nothing was persisted');
});

test('[redis] DEMO-2 idempotency middleware replays and rejects reuse with the real store', async (t) => {
  if (!redisReady) return t.skip('Redis unavailable');

  let handled = 0;
  const app = express();
  app.use(express.json());
  app.post('/probe', createIdempotencyMiddleware(), (req, res) => {
    handled += 1;
    res.status(201).json({ created: handled });
  });
  app.use(errorHandler);
  const probe = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));

  try {
    const url = `http://127.0.0.1:${probe.address().port}/probe`;
    const key = `demo3-it-${crypto.randomUUID()}`;
    const send = (body) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
      });

    const first = await send({ a: 1 });
    assert.equal(first.status, 201);

    // The completed record is persisted fire-and-forget; wait for it.
    let replay;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      replay = await send({ a: 1 });
      if (replay.headers.get('x-idempotency-replayed') === 'true') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(replay.headers.get('x-idempotency-replayed'), 'true');
    assert.equal(handled, 1, 'handler ran once');

    const reused = await send({ a: 2 });
    assert.equal(reused.status, 422);
  } finally {
    await new Promise((resolve) => probe.close(resolve));
  }
});

test('[postgres] reminder repository SQL works end-to-end, including the duration date window (rolled back)', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');
  const repo = await import('../src/features/reminders/reminders-repository.js');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const today = (
      await client.query("SELECT (now() AT TIME ZONE 'Africa/Cairo')::date::text AS d")
    ).rows[0].d;
    const tomorrow = (await client.query('SELECT ($1::date + 1)::text AS d', [today])).rows[0].d;

    const created = await repo.createReminder(
      {
        elderId: elder.user_id,
        caregiverId: null,
        type: 'med',
        title: 'Integration probe',
        scheduledTime: '08:00',
        startDate: today,
        durationDays: 1,
        remainingPills: 7,
      },
      client
    );
    assert.equal(created.status, 'pending');

    const onStartDay = await repo.listRemindersForDate(elder.user_id, today, client);
    assert.ok(onStartDay.some((r) => r.reminder_id === created.reminder_id));

    // duration_days = 1 means the reminder covers the start date only.
    const nextDay = await repo.listRemindersForDate(elder.user_id, tomorrow, client);
    assert.ok(!nextDay.some((r) => r.reminder_id === created.reminder_id));

    const updated = await repo.updateReminder(
      created.reminder_id,
      elder.user_id,
      { title: 'Renamed', durationDays: 3 },
      client
    );
    assert.equal(updated.title, 'Renamed');
    assert.equal(updated.duration_days, 3);

    const refilled = await repo.setRemainingPills(created.reminder_id, elder.user_id, 30, client);
    assert.equal(refilled.remaining_pills, 30);

    // Low-stock notification INSERT (type 'stock') against the real schema.
    await repo.createLowStockNotification({ ...refilled, remaining_pills: 4 }, client);
    const stock = await client.query(
      "SELECT type, reference_id FROM notification WHERE user_id = $1 AND type = 'stock'",
      [elder.user_id]
    );
    assert.ok(stock.rows.some((row) => row.reference_id === created.reminder_id));

    const deleted = await repo.deleteReminder(created.reminder_id, elder.user_id, client);
    assert.equal(deleted.reminder_id, created.reminder_id);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('[postgres] check-in, location log and notification read-all execute their SQL (created rows are removed)', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const created = { checkin: null, location: null };
  const post = (path, body, method = 'POST') =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });

  try {
    const checkin = await post('/api/checkins', {
      user_id: elder.user_id,
      mood: 'happy',
      took_medicines: true,
      water_cups: 3,
      walking_minutes: 10,
      drank_water: true,
      moved_today: true,
    });
    assert.equal(checkin.status, 201);
    created.checkin = (await checkin.json()).checkin.checkin_id;

    const location = await post('/api/locations/log', {
      user_id: elder.user_id,
      lat: 30.05,
      lng: 31.24,
      context: 'hospital_search',
    });
    assert.equal(location.status, 201);
    const logged = (await location.json()).location;
    created.location = logged.location_id;
    assert.equal(logged.context, 'hosp');

    const readAll = await post('/api/notifications/read-all', { elder_id: elder.user_id }, 'PATCH');
    assert.equal(readAll.status, 200);
    assert.equal(typeof (await readAll.json()).updated_count, 'number');

    // Weekly report now sees today's check-in in the real aggregate SQL.
    const report = await (
      await fetch(`${baseUrl}/api/elders/${elder.user_id}/weekly-report`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.ok(report.daily_adherence.at(-1).ratio === 1);
    assert.ok(report.active_movement_days >= 1);
  } finally {
    if (created.checkin) {
      await pool.query('DELETE FROM daily_checkin WHERE checkin_id = $1', [created.checkin]);
    }
    if (created.location) {
      await pool.query('DELETE FROM location_log WHERE location_id = $1', [created.location]);
    }
  }
});

test('[postgres + recording gateway] check-in emits elder_status_update to the elder and only consenting caregivers', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const emitted = [];
  const recorder = {
    io: null,
    toElder: (id, event, payload) => emitted.push({ to: 'elder', id, event, payload }),
    toCaregiver: (id, event, payload) => emitted.push({ to: 'caregiver', id, event, payload }),
    toRoom() {},
    async close() {},
  };
  const app = createApp({ socket: recorder });
  const local = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => local.once('listening', resolve));

  let checkinId = null;
  try {
    const response = await fetch(`http://127.0.0.1:${local.address().port}/api/checkins`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ user_id: elder.user_id, mood: 'fine' }),
    });
    assert.equal(response.status, 201);
    checkinId = (await response.json()).checkin.checkin_id;

    const expected = (
      await pool.query(
        `SELECT caregiver_id FROM elder_caregiver_link
         WHERE user_id = $1 AND consent_status = 'approved'
           AND caregiver_daily_summary = TRUE`,
        [elder.user_id]
      )
    ).rows
      .map((row) => row.caregiver_id)
      .sort();

    const toElder = emitted.filter((e) => e.to === 'elder');
    assert.equal(toElder.length, 1);
    assert.equal(toElder[0].id, elder.user_id);
    assert.equal(toElder[0].event, 'elder_status_update');
    assert.deepEqual(Object.keys(toElder[0].payload).sort(), [
      'elder_id',
      'mood',
      'status',
      'updated_at',
    ]);
    assert.equal(toElder[0].payload.elder_id, elder.user_id);
    assert.equal(toElder[0].payload.mood, 'fine');

    const recipients = emitted
      .filter((e) => e.to === 'caregiver')
      .map((e) => e.id)
      .sort();
    assert.deepEqual(recipients, expected);
    for (const event of emitted) {
      assert.equal(event.event, 'elder_status_update');
    }
  } finally {
    if (checkinId) {
      await pool.query('DELETE FROM daily_checkin WHERE checkin_id = $1', [checkinId]);
    }
    await new Promise((resolve) => local.close(resolve));
  }
});

test('[postgres] caregiver reads go through the real consent SQL (approved link vs stranger)', async (t) => {
  if (!dbReady) return t.skip('PostgreSQL / seed data unavailable');

  const { rows } = await pool.query(
    `SELECT caregiver_id, user_id, share_meds
     FROM elder_caregiver_link
     WHERE consent_status = 'approved'
     LIMIT 1`
  );
  if (!rows.length) return t.skip('no approved caregiver link in seed');
  const link = rows[0];

  const tokens = createJwtTokenProvider({
    accessSecret: process.env.JWT_SECRET,
    refreshSecret: 'demo3-integration-refresh-123456',
  });
  const asCaregiver = (id) =>
    tokens.issueAccess({ user_id: id, role: 'family', phone: '+201000000009' });
  const read = (path, bearer) =>
    fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${bearer}` } });

  // read_only consent: an approved link may read the medical card.
  const linked = await read(
    `/api/elders/${link.user_id}/medical-card`,
    asCaregiver(link.caregiver_id)
  );
  assert.equal(linked.status, 200);

  // share_meds consent gates the weekly report according to the link flag.
  const report = await read(
    `/api/elders/${link.user_id}/weekly-report`,
    asCaregiver(link.caregiver_id)
  );
  assert.equal(report.status, link.share_meds ? 200 : 403);

  // A caregiver with no link is refused.
  const stranger = await read(
    `/api/elders/${link.user_id}/medical-card`,
    asCaregiver(crypto.randomUUID())
  );
  assert.equal(stranger.status, 403);

  // Reads still work for an approved caregiver (read_only), but the caregiver
  // cannot write on the elder's behalf. These requests are rejected before any
  // INSERT/UPDATE, so they change nothing.
  const notifications = await read(
    `/api/notifications?elder_id=${link.user_id}`,
    asCaregiver(link.caregiver_id)
  );
  assert.equal(notifications.status, 200);
  const strangerNotifications = await read(
    `/api/notifications?elder_id=${link.user_id}`,
    asCaregiver(crypto.randomUUID())
  );
  assert.equal(strangerNotifications.status, 403);

  const write = (method, path, body, bearer) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
  for (const bearer of [asCaregiver(link.caregiver_id), asCaregiver(crypto.randomUUID())]) {
    const checkin = await write(
      'POST',
      '/api/checkins',
      { user_id: link.user_id, mood: 'happy' },
      bearer
    );
    assert.equal(checkin.status, 403);
    assert.equal((await checkin.json()).error.code, 'CAREGIVER_CHECKIN_NOT_PERMITTED');
  }

  // read-all is no longer refused outright: an unlinked caregiver fails real
  // consent, and a web caregiver fails the gate. (A linked caregiver's success
  // path is exercised in the rolled-back isolation test, not against live rows.)
  const readAll = async (bearer) => {
    const response = await write(
      'PATCH',
      '/api/notifications/read-all',
      { elder_id: link.user_id },
      bearer
    );
    return { status: response.status, code: (await response.json()).error?.code };
  };
  assert.deepEqual(await readAll(asCaregiver(crypto.randomUUID())), {
    status: 403,
    code: 'FORBIDDEN',
  });
  const webToken = tokens.issueAccess({
    user_id: link.caregiver_id,
    role: 'family',
    phone: '+201000000009',
    client_type: 'web',
  });
  assert.deepEqual(await readAll(webToken), { status: 403, code: 'WEB_PORTAL_READ_ONLY' });
});
