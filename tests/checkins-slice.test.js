import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createCheckinsRouter } from '../src/features/checkins/checkins-routes.js';
import { createCheckinsService } from '../src/features/checkins/checkins-service.js';
import { parseCheckinInput } from '../src/features/checkins/checkins-schemas.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';

const code = (body) => {
  try {
    parseCheckinInput(body);
  } catch (error) {
    assert.equal(error.status, 400);
    assert.ok(error.messageAr && error.messageEn);
    return error.code;
  }
  return null;
};

test('validation: defaults, accepted ranges and the established error codes', () => {
  assert.deepEqual(parseCheckinInput({ mood: 'happy' }), {
    mood: 'happy',
    water_cups: 0,
    walking_minutes: 0,
    took_medicines: false,
    drank_water: false,
    moved_today: false,
  });
  assert.equal(
    parseCheckinInput({ mood: 'tired', water_cups: 20, walking_minutes: 180 }).mood,
    'tired'
  );

  assert.equal(code({}), 'INVALID_MOOD');
  assert.equal(code({ mood: 'angry' }), 'INVALID_MOOD');
  assert.equal(code({ mood: null }), 'INVALID_MOOD');
  assert.equal(code({ mood: 'happy', water_cups: 21 }), 'INVALID_WATER_CUPS');
  assert.equal(code({ mood: 'happy', water_cups: -1 }), 'INVALID_WATER_CUPS');
  assert.equal(code({ mood: 'happy', water_cups: 1.5 }), 'INVALID_WATER_CUPS');
  assert.equal(code({ mood: 'happy', water_cups: '3' }), 'INVALID_WATER_CUPS');
  assert.equal(code({ mood: 'happy', water_cups: null }), 'INVALID_WATER_CUPS');
  assert.equal(code({ mood: 'happy', walking_minutes: 181 }), 'INVALID_WALKING_MINUTES');
  assert.equal(code({ mood: 'happy', walking_minutes: 0.5 }), 'INVALID_WALKING_MINUTES');
  for (const field of ['took_medicines', 'drank_water', 'moved_today']) {
    assert.equal(code({ mood: 'happy', [field]: 'yes' }), 'INVALID_BOOLEAN_FIELD', field);
    assert.equal(code({ mood: 'happy', [field]: 1 }), 'INVALID_BOOLEAN_FIELD', field);
  }
});

test('validation: the first failing check wins, in the original order', () => {
  assert.equal(
    code({ mood: 'bad', water_cups: 99, walking_minutes: 999, took_medicines: 'x' }),
    'INVALID_MOOD'
  );
  assert.equal(
    code({ mood: 'happy', water_cups: 99, walking_minutes: 999, took_medicines: 'x' }),
    'INVALID_WATER_CUPS'
  );
  assert.equal(
    code({ mood: 'happy', walking_minutes: 999, took_medicines: 'x' }),
    'INVALID_WALKING_MINUTES'
  );
});

async function withRouter(user, service, fn) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/checkins',
    createCheckinsRouter({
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
    await fn(`http://127.0.0.1:${server.address().port}/api/checkins`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('an elder omitting user_id checks in for themselves; another elder is refused', async () => {
  const calls = [];
  const service = {
    createCheckin: async (elderId, body) => {
      calls.push([elderId, body.user_id]);
      return { checkin_id: 'c1', mood: body.mood };
    },
    publishStatus: async () => {},
  };
  await withRouter({ role: 'elder', user_id: ELDER }, service, async (url) => {
    const own = await post(url, { mood: 'happy' });
    assert.equal(own.status, 201);
    assert.deepEqual(calls, [[ELDER, ELDER]]);

    const other = await post(url, { user_id: OTHER, mood: 'happy' });
    assert.equal(other.status, 403);
    assert.equal((await other.json()).error.code, 'FORBIDDEN');

    const malformed = await post(url, { user_id: 'nope', mood: 'happy' });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, 'INVALID_USER_ID');
    assert.equal(calls.length, 1);
  });
});

test('caregivers are refused whatever their client type, link or consent', async () => {
  for (const clientType of ['mobile', 'web', undefined]) {
    await withRouter(
      { role: 'family', user_id: CAREGIVER, client_type: clientType },
      {},
      async (url) => {
        const response = await post(url, { user_id: ELDER, mood: 'happy' });
        assert.equal(response.status, 403);
        assert.equal((await response.json()).error.code, 'CAREGIVER_CHECKIN_NOT_PERMITTED');
      }
    );
  }
});

test('route chain: authorization first, then optional idempotency, then the handler', () => {
  const router = createCheckinsRouter({
    service: {},
    idempotencyMiddleware: function sharedIdempotency(_req, _res, next) {
      next();
    },
  });
  const names = router.stack.find((l) => l.route?.path === '/').route.stack.map((l) => l.name);
  assert.deepEqual(names, ['authorize', 'sharedIdempotency', 'create']);
});

test('service: unknown elder is 404; emits elder_status_update to elder and daily-summary caregivers', async () => {
  const inserted = [];
  const emitted = [];
  const service = createCheckinsService({
    repo: {
      elderExists: async (id) => id === ELDER,
      insertCheckin: async (id, data) => {
        inserted.push([id, data]);
        return { mood: data.mood, created_at: '2026-01-01T00:00:00Z' };
      },
      findDailySummaryCaregiverIds: async () => ['c1', 'c2'],
    },
    socket: {
      toElder: (id, event, payload) => emitted.push(['elder', id, event, payload]),
      toCaregiver: (id, event, payload) => emitted.push(['caregiver', id, event, payload]),
    },
  });

  await assert.rejects(
    service.createCheckin(OTHER, { mood: 'happy' }),
    (e) => e.status === 404 && e.code === 'ELDER_NOT_FOUND'
  );
  assert.equal(inserted.length, 0);

  const checkin = await service.createCheckin(ELDER, { mood: 'fine', water_cups: 3 });
  assert.equal(inserted[0][1].water_cups, 3);
  await service.publishStatus(ELDER, checkin);

  const expectedPayload = {
    elder_id: ELDER,
    status: 'checked_in',
    mood: 'fine',
    updated_at: '2026-01-01T00:00:00Z',
  };
  assert.deepEqual(emitted, [
    ['elder', ELDER, 'elder_status_update', expectedPayload],
    ['caregiver', 'c1', 'elder_status_update', expectedPayload],
    ['caregiver', 'c2', 'elder_status_update', expectedPayload],
  ]);
});

test('service: a socket failure never fails the saved check-in', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const service = createCheckinsService({
      repo: { findDailySummaryCaregiverIds: async () => ['c1'] },
      socket: {
        toElder() {
          throw new Error('down');
        },
        toCaregiver() {},
      },
    });
    await service.publishStatus(ELDER, { mood: 'happy', created_at: 'x' });
  } finally {
    console.error = quiet;
  }
});
