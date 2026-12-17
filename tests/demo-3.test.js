import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createJwtTokenProvider } from '../src/infra/jwt.js';

const app = createApp();

const protectedRequests = [
  ['GET', '/api/reminders?elder_id=10000000-0000-4000-8000-000000000001'],
  ['GET', '/api/appointments?elder_id=10000000-0000-4000-8000-000000000001'],
  ['POST', '/api/checkins'],
  ['GET', '/api/elders/10000000-0000-4000-8000-000000000001/medical-card'],
  ['GET', '/api/hospitals/saved?elder_id=10000000-0000-4000-8000-000000000001'],
  ['POST', '/api/locations/log'],
  ['GET', '/api/notifications?elder_id=10000000-0000-4000-8000-000000000001'],
  ['GET', '/api/way-home?elder_id=10000000-0000-4000-8000-000000000001'],
];

test('DEMO-3: protected APIs reject requests without authentication', async (t) => {
  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise((resolve) => server.once('listening', resolve));

    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    for (const [method, path] of protectedRequests) {
      await t.test(`${method} ${path} returns 401 without token`, async () => {
        const response = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
          },
          ...(method === 'POST' ? { body: '{}' } : {}),
        });

        assert.equal(response.status, 401);
      });
    }
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});

test('DEMO-3: web-portal caregiver tokens are refused on every gated write', async () => {
  const previousSecret = process.env.JWT_SECRET;
  const secret = 'demo3-test-access-secret-123456';
  process.env.JWT_SECRET = secret;

  const elderId = '10000000-0000-4000-8000-000000000001';
  const tokens = createJwtTokenProvider({
    accessSecret: secret,
    refreshSecret: 'demo3-test-refresh-secret-123456',
  });
  const accessToken = tokens.issueAccess({
    user_id: '20000000-0000-4000-8000-000000000001',
    role: 'family',
    phone: '+201000000001',
    client_type: 'web',
  });

  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const requests = [
      ['POST', '/api/reminders', { elder_id: elderId }],
      ['POST', '/api/appointments', { elder_id: elderId }],
      ['POST', '/api/hospitals', { user_id: elderId }],
      ['PUT', `/api/elders/${elderId}/medical-card`, {}],
    ];

    for (const [method, path, body] of requests) {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(body),
      });

      assert.equal(response.status, 403, `${method} ${path}`);
      const payload = await response.json();
      assert.equal(payload.error.code, 'WEB_PORTAL_READ_ONLY');
    }
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    if (previousSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = previousSecret;
    }
  }
});

async function withServer(fn) {
  const secret = 'demo3-test-access-secret-123456';
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const tokens = createJwtTokenProvider({
    accessSecret: secret,
    refreshSecret: 'demo3-test-refresh-secret-123456',
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, role, userId, body) => {
      const headers = { 'Content-Type': 'application/json' };
      if (role) {
        headers.Authorization = `Bearer ${tokens.issueAccess({
          user_id: userId,
          role,
          phone: '+201000000001',
        })}`;
      }
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: JSON.stringify(body),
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

test('DEMO-3: check-in, location log and notification read-all enforce auth, admin block and ownership without mobile-only gating', async () => {
  const elderId = '10000000-0000-4000-8000-000000000001';
  const otherElderId = '10000000-0000-4000-8000-000000000002';
  const adminId = '30000000-0000-4000-8000-000000000001';
  const endpoints = [
    ['POST', '/api/checkins', 'user_id'],
    ['POST', '/api/locations/log', 'user_id'],
    ['PATCH', '/api/notifications/read-all', 'elder_id'],
  ];

  await withServer(async (call) => {
    for (const [method, path, field] of endpoints) {
      const label = `${method} ${path}`;

      const anon = await call(method, path, null, null, { [field]: elderId });
      assert.equal(anon.status, 401, `${label} without token`);

      const admin = await call(method, path, 'admin', adminId, {
        [field]: elderId,
      });
      assert.equal(admin.status, 403, `${label} as admin`);

      const badId = await call(method, path, 'elder', elderId, {
        [field]: 'not-a-uuid',
      });
      assert.equal(badId.status, 400, `${label} invalid UUID`);

      const crossElder = await call(method, path, 'elder', elderId, {
        [field]: otherElderId,
      });
      assert.equal(crossElder.status, 403, `${label} elder acting for another elder`);
      assert.notEqual(
        crossElder.payload.error.code,
        'WEB_PORTAL_READ_ONLY',
        `${label} must not be mobile-gated`
      );
    }
  });
});

test('DEMO-3: weekly-report and PDF reject malformed elder IDs with 400', async () => {
  const elderId = '10000000-0000-4000-8000-000000000001';

  await withServer(async (call) => {
    for (const suffix of ['', '/pdf']) {
      const response = await call(
        'GET',
        `/api/elders/not-a-uuid/weekly-report${suffix}`,
        'elder',
        elderId
      );
      assert.equal(response.status, 400, `weekly-report${suffix}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Reviewer scenarios exercised through the full app. Every case here is decided
// before any database access, so they run without PostgreSQL or Redis.
// ---------------------------------------------------------------------------

const ELDER_ID = '10000000-0000-4000-8000-000000000001';
const OTHER_ELDER_ID = '10000000-0000-4000-8000-000000000002';
const ADMIN_ID = '30000000-0000-4000-8000-000000000001';

const readPaths = (id) => [
  ['reminders', `/api/reminders?elder_id=${id}`],
  ['appointments', `/api/appointments?elder_id=${id}`],
  ['saved hospitals', `/api/hospitals/saved?elder_id=${id}`],
  ['notifications', `/api/notifications?elder_id=${id}`],
  ['medical card', `/api/elders/${id}/medical-card`],
  ['weekly report', `/api/elders/${id}/weekly-report`],
  ['home address', `/api/elders/${id}/home-address`],
];

function assertBilingual(response, label) {
  assert.ok(response.payload?.error?.code, `${label}: error code`);
  assert.match(response.payload.error.message_ar, /[؀-ۿ]/, `${label}: Arabic message`);
  assert.ok(response.payload.error.message_en, `${label}: English message`);
}

test('DEMO-3: administrators are blocked from every care read area', async () => {
  await withServer(async (call) => {
    for (const [name, path] of readPaths(ELDER_ID)) {
      const response = await call('GET', path, 'admin', ADMIN_ID);
      assert.equal(response.status, 403, name);
      assert.equal(response.payload.error.code, 'FORBIDDEN', name);
    }
    const wayHome = await call(
      'GET',
      '/api/way-home/route?origin_lat=30&origin_lng=31&dest_lat=30.1&dest_lng=31.1',
      'admin',
      ADMIN_ID
    );
    assert.equal(wayHome.status, 403);
  });
});

test('DEMO-3: an elder cannot read another elder across every care area', async () => {
  await withServer(async (call) => {
    for (const [name, path] of readPaths(OTHER_ELDER_ID)) {
      const response = await call('GET', path, 'elder', ELDER_ID);
      assert.equal(response.status, 403, name);
      assert.equal(response.payload.error.code, 'FORBIDDEN', name);
      assertBilingual(response, name);
    }
  });
});

test('DEMO-3: a malformed elder id is a bilingual 400 in every care area', async () => {
  await withServer(async (call) => {
    for (const [name, path] of readPaths('not-a-uuid')) {
      const response = await call('GET', path, 'elder', ELDER_ID);
      assert.equal(response.status, 400, name);
      assertBilingual(response, name);
    }
  });
});

test('DEMO-3: query and body validation errors use the bilingual envelope', async () => {
  const cases = [
    [
      'notifications category',
      'GET',
      `/api/notifications?elder_id=${ELDER_ID}&category=everything`,
      undefined,
      'INVALID_CATEGORY',
    ],
    [
      'hospital search lat without lng',
      'GET',
      `/api/hospitals/saved?elder_id=${ELDER_ID}&lat=30.05`,
      undefined,
      'INVALID_COORDINATES',
    ],
    [
      'hospital search blank specialty',
      'GET',
      `/api/hospitals/saved?elder_id=${ELDER_ID}&specialty=%20`,
      undefined,
      'INVALID_HOSPITAL_DATA',
    ],
    [
      'way-home coordinates',
      'GET',
      '/api/way-home/route?origin_lat=abc&origin_lng=31&dest_lat=30.1&dest_lng=31.1',
      undefined,
      'INVALID_COORDINATES',
    ],
    [
      'way-home travel mode',
      'GET',
      '/api/way-home/route?origin_lat=30&origin_lng=31&dest_lat=30.1&dest_lng=31.1&mode=flying',
      undefined,
      'INVALID_TRAVEL_MODE',
    ],
    [
      'location log context safe_zone is no longer accepted',
      'POST',
      '/api/locations/log',
      { lat: 30.05, lng: 31.24, context: 'safe_zone' },
      'INVALID_LOCATION_DATA',
    ],
  ];

  await withServer(async (call) => {
    for (const [name, method, path, body, code] of cases) {
      const response = await call(method, path, 'elder', ELDER_ID, body);
      assert.equal(response.status, 400, name);
      assert.equal(response.payload.error.code, code, name);
      assertBilingual(response, name);
    }
  });
});

test('DEMO-3: an unknown route returns the bilingual 404 envelope', async () => {
  await withServer(async (call) => {
    const response = await call('GET', '/api/does-not-exist', 'elder', ELDER_ID);
    assert.equal(response.status, 404);
    assert.equal(response.payload.error.code, 'NOT_FOUND');
    assertBilingual(response, 'not found');
  });
});
