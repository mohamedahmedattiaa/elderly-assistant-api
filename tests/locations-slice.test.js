import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createLocationsRouter } from '../src/features/locations/locations-routes.js';
import { createLocationsService } from '../src/features/locations/locations-service.js';
import {
  CONTEXT_MAPPING,
  parseLocationInput,
} from '../src/features/locations/locations-schemas.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';

const GOOD = { lat: 30.05, lng: 31.23, context: 'hospital_search' };

const invalid = (body) =>
  assert.throws(
    () => parseLocationInput(body),
    (e) =>
      e.status === 400 && e.code === 'INVALID_LOCATION_DATA' && Boolean(e.messageAr && e.messageEn),
    JSON.stringify(body)
  );

test('context matrix: hospital_search, way_home and sos map to their column values', () => {
  assert.deepEqual(CONTEXT_MAPPING, { hospital_search: 'hosp', way_home: 'way_home', sos: 'sos' });
  for (const [context, databaseContext] of Object.entries(CONTEXT_MAPPING)) {
    assert.equal(parseLocationInput({ ...GOOD, context }).databaseContext, databaseContext);
  }
  // Database-only contexts and anything else are not accepted from clients.
  for (const context of ['hosp', 'home', 'nearby', 'safe_zone', '', 'HOSPITAL_SEARCH', null, 5]) {
    invalid({ ...GOOD, context });
  }
  invalid({ lat: GOOD.lat, lng: GOOD.lng });
  invalid({ ...GOOD, context: 'toString' });
  invalid({ ...GOOD, context: '__proto__' });
});

test('coordinate validation: finite numbers within range only', () => {
  parseLocationInput({ ...GOOD, lat: 90, lng: -180 });
  for (const bad of [
    { lat: 91 },
    { lat: -91 },
    { lng: 181 },
    { lng: -181 },
    { lat: '30' },
    { lat: null },
    { lat: undefined },
    { lng: undefined },
  ]) {
    invalid({ ...GOOD, ...bad });
  }
  invalid(undefined);
  invalid({});
});

async function withRouter(user, service, fn) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/locations',
    createLocationsRouter({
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
    await fn(`http://127.0.0.1:${server.address().port}/api/locations/log`);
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

test('an elder omitting user_id logs their own location; another elder id is refused', async () => {
  const calls = [];
  const service = {
    logLocation: async (elderId, body) => {
      calls.push([elderId, body.user_id]);
      return { location_id: 'l1' };
    },
  };
  await withRouter({ role: 'elder', user_id: ELDER }, service, async (url) => {
    const own = await post(url, GOOD);
    assert.equal(own.status, 201);
    assert.deepEqual(calls, [[ELDER, ELDER]]);

    const explicit = await post(url, { ...GOOD, user_id: ELDER });
    assert.equal(explicit.status, 201);

    const other = await post(url, { ...GOOD, user_id: OTHER });
    assert.equal(other.status, 403);
    assert.equal((await other.json()).error.code, 'FORBIDDEN');

    const malformed = await post(url, { ...GOOD, user_id: 'nope' });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, 'INVALID_USER_ID');
    assert.equal(calls.length, 2);
  });
});

test('a web caregiver is refused before consent, validation or any database work', async () => {
  await withRouter({ role: 'family', user_id: CAREGIVER, client_type: 'web' }, {}, async (url) => {
    for (const body of [{ ...GOOD, user_id: ELDER }, { user_id: 'not-a-uuid' }, {}]) {
      const response = await post(url, body);
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, 'WEB_PORTAL_READ_ONLY');
    }
  });
});

test('route chain: role, gate, elder resolution, consent, then optional idempotency', () => {
  const router = createLocationsRouter({
    service: {},
    idempotencyMiddleware: function sharedIdempotency(_req, _res, next) {
      next();
    },
  });
  const names = router.stack.find((l) => l.route?.path === '/log').route.stack.map((l) => l.name);
  assert.equal(names[1], 'requireMobileClientAuthorization');
  assert.equal(names[2], 'resolveElder');
  assert.ok(names.indexOf('sharedIdempotency') > names.indexOf('resolveElder') + 1);
  assert.equal(names.at(-1), 'log');
});

test('service: unknown elder is 404 ELDER_NOT_FOUND; insert gets the mapped context', async () => {
  const inserted = [];
  const service = createLocationsService({
    repo: {
      elderExists: async (id) => id === ELDER,
      insertLocation: async (row) => {
        inserted.push(row);
        return { location_id: 'l1', ...row };
      },
    },
  });

  await assert.rejects(
    service.logLocation(OTHER, GOOD),
    (e) => e.status === 404 && e.code === 'ELDER_NOT_FOUND'
  );
  assert.equal(inserted.length, 0);

  await service.logLocation(ELDER, { ...GOOD, context: 'sos' });
  assert.deepEqual(inserted, [{ elderId: ELDER, lat: 30.05, lng: 31.23, databaseContext: 'sos' }]);
});
