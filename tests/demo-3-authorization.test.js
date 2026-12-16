// DB-free authorization regression tests for DEMO-3 write paths.
// Every assertion below is decided before any database lookup, so these tests
// never touch PostgreSQL or Redis.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createJwtTokenProvider } from '../src/infra/jwt.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER_ELDER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';
const THING = '40000000-0000-4000-8000-000000000001';

async function withServer(fn) {
  const secret = 'demo3-authz-access-secret-123456';
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const tokens = createJwtTokenProvider({
    accessSecret: secret,
    refreshSecret: 'demo3-authz-refresh-secret-123456',
  });
  const server = createApp().listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, { role, userId, body, headers = {}, clientType } = {}) => {
      const requestHeaders = { 'Content-Type': 'application/json', ...headers };
      if (role) {
        requestHeaders.Authorization = `Bearer ${tokens.issueAccess({
          user_id: userId,
          role,
          phone: '+201000000001',
          client_type: clientType,
        })}`;
      }
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, payload: await response.json() };
    };
    await fn(call);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
}

test('check-in: a caregiver cannot create one, whatever their link or consent flags', async () => {
  await withServer(async (call) => {
    const response = await call('POST', '/api/checkins', {
      role: 'family',
      userId: CAREGIVER,
      body: { user_id: ELDER, mood: 'happy', took_medicines: true },
    });
    assert.equal(response.status, 403);
    assert.equal(response.payload.error.code, 'CAREGIVER_CHECKIN_NOT_PERMITTED');
  });
});

test('check-in: an elder passes authorization for their own id only', async () => {
  await withServer(async (call) => {
    // An invalid mood is rejected by validation, which runs after authorization,
    // so a 400 here proves the elder was authorized without touching the database.
    const own = await call('POST', '/api/checkins', {
      role: 'elder',
      userId: ELDER,
      body: { user_id: ELDER, mood: 'invalid' },
    });
    assert.equal(own.status, 400);
    assert.equal(own.payload.error.code, 'INVALID_MOOD');

    const other = await call('POST', '/api/checkins', {
      role: 'elder',
      userId: ELDER,
      body: { user_id: OTHER_ELDER, mood: 'happy' },
    });
    assert.equal(other.status, 403);
    assert.equal(other.payload.error.code, 'FORBIDDEN');
  });
});

test('notifications read-all: a web caregiver is refused, an elder only for their own id', async () => {
  await withServer(async (call) => {
    const caregiver = await call('PATCH', '/api/notifications/read-all', {
      role: 'family',
      userId: CAREGIVER,
      clientType: 'web',
      body: { elder_id: ELDER },
    });
    assert.equal(caregiver.status, 403);
    assert.equal(caregiver.payload.error.code, 'WEB_PORTAL_READ_ONLY');

    const other = await call('PATCH', '/api/notifications/read-all', {
      role: 'elder',
      userId: ELDER,
      body: { elder_id: OTHER_ELDER },
    });
    assert.equal(other.status, 403);
    assert.equal(other.payload.error.code, 'FORBIDDEN');

    const invalid = await call('PATCH', '/api/notifications/read-all', {
      role: 'elder',
      userId: ELDER,
      body: { elder_id: 'nope' },
    });
    assert.equal(invalid.status, 400);
  });
});

const caregiverWrites = [
  ['POST', '/api/reminders', { elder_id: ELDER }],
  ['PATCH', `/api/reminders/${THING}`, {}],
  ['DELETE', `/api/reminders/${THING}`, undefined],
  ['PATCH', `/api/reminders/${THING}/refill`, {}],
  ['POST', `/api/reminders/${THING}/log-dose`, {}],
  ['POST', '/api/appointments', { elder_id: ELDER }],
  ['PATCH', `/api/appointments/${THING}`, {}],
  ['PATCH', `/api/appointments/${THING}/cancel`, {}],
  ['POST', '/api/hospitals', { user_id: ELDER }],
  ['PUT', `/api/hospitals/${THING}`, {}],
  ['DELETE', `/api/hospitals/${THING}`, undefined],
  ['PUT', `/api/elders/${ELDER}/medical-card`, {}],
];

test('mobile-client gate: forged mobile headers or body fields cannot upgrade a web token', async () => {
  const forged = {
    'X-Client-Type': 'mobile',
    'X-Client': 'flutter',
    'X-Mobile-Client': 'true',
    'X-Platform': 'android',
    'X-App-Version': '1.0.0',
    'X-Requested-With': 'com.rafiq.mobile',
    'User-Agent': 'Dart/3.3 (dart:io)',
    Origin: 'app://rafiq-mobile',
  };

  await withServer(async (call) => {
    for (const [method, path, body] of caregiverWrites) {
      const forgedBody =
        body === undefined ? undefined : { ...body, client: 'mobile', client_type: 'mobile' };
      const response = await call(method, path, {
        role: 'family',
        userId: CAREGIVER,
        body: forgedBody,
        headers: forged,
        clientType: 'web',
      });
      assert.equal(response.status, 403, `${method} ${path}`);
      // The gate runs before the consent lookup, so no database is needed and the
      // failure reason is the signed web client claim, not consent.
      assert.equal(response.payload.error.code, 'WEB_PORTAL_READ_ONLY', `${method} ${path}`);
    }
  });
});

test('hospital and appointment writes: the elder role is refused by role, not by the mobile gate', async () => {
  await withServer(async (call) => {
    for (const [method, path, body] of caregiverWrites.filter(
      ([, path]) => path.includes('/hospitals') || path.includes('/appointments')
    )) {
      const response = await call(method, path, { role: 'elder', userId: ELDER, body });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal(response.payload.error.code, 'FORBIDDEN', `${method} ${path}`);
    }
  });
});
