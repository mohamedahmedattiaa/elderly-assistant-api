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

test('DEMO-3: caregiver writes fail closed without trusted mobile-client authorization', async () => {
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
      assert.equal(payload.error.code, 'MOBILE_CLIENT_AUTHORIZATION_UNAVAILABLE');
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
        'MOBILE_CLIENT_AUTHORIZATION_UNAVAILABLE',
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
