import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createWayHomeRouter } from '../src/features/way-home/way-home-routes.js';
import { parseCoordinate } from '../src/features/way-home/way-home-schemas.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';

const QUERY = 'origin_lat=30.05&origin_lng=31.23&dest_lat=30.06&dest_lng=31.24';

async function withRouter(user, directions, fn) {
  const app = express();
  app.use(
    '/api/way-home',
    createWayHomeRouter({
      directions,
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
    await fn(`http://127.0.0.1:${server.address().port}/api/way-home/route`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const body = async (response) => ({
  status: response.status,
  code: (await response.json()).error?.code,
});

test('an elder gets directions for their own route with the parsed coordinates and mode', async () => {
  const calls = [];
  const directions = async (args) => {
    calls.push(args);
    return { distance_meters: 600 };
  };
  await withRouter({ role: 'elder', user_id: ELDER }, directions, async (url) => {
    const response = await fetch(`${url}?${QUERY}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { distance_meters: 600 });
    assert.deepEqual(calls[0], {
      origin: { lat: 30.05, lng: 31.23 },
      destination: { lat: 30.06, lng: 31.24 },
      mode: 'walking',
    });

    await fetch(`${url}?${QUERY}&mode=driving&elder_id=${ELDER}`);
    assert.equal(calls[1].mode, 'driving');
  });
});

test('an elder cannot request another elder route', async () => {
  let called = 0;
  await withRouter(
    { role: 'elder', user_id: ELDER },
    async () => {
      called += 1;
    },
    async (url) => {
      assert.deepEqual(await body(await fetch(`${url}?${QUERY}&elder_id=${OTHER}`)), {
        status: 403,
        code: 'FORBIDDEN',
      });
    }
  );
  assert.equal(called, 0);
});

test('validation keeps its codes and order: coordinates, then travel mode; no directions call', async () => {
  let called = 0;
  await withRouter(
    { role: 'elder', user_id: ELDER },
    async () => {
      called += 1;
    },
    async (url) => {
      const cases = [
        ['', 'INVALID_COORDINATES'],
        ['origin_lat=30&origin_lng=31&dest_lat=30', 'INVALID_COORDINATES'],
        ['origin_lat=95&origin_lng=31&dest_lat=30&dest_lng=31', 'INVALID_COORDINATES'],
        ['origin_lat=abc&origin_lng=31&dest_lat=30&dest_lng=31', 'INVALID_COORDINATES'],
        [`${QUERY}&mode=flying`, 'INVALID_TRAVEL_MODE'],
        // Bad coordinates win over a bad mode.
        ['origin_lat=999&origin_lng=31&dest_lat=30&dest_lng=31&mode=flying', 'INVALID_COORDINATES'],
      ];
      for (const [query, code] of cases) {
        const result = await body(await fetch(`${url}?${query}`));
        assert.deepEqual(result, { status: 400, code }, query);
      }
    }
  );
  assert.equal(called, 0);
});

test('a caregiver must name a valid elder before anything else runs', async () => {
  await withRouter(
    { role: 'family', user_id: CAREGIVER },
    async () => ({}),
    async (url) => {
      assert.deepEqual(await body(await fetch(`${url}?${QUERY}`)), {
        status: 400,
        code: 'INVALID_ELDER_ID',
      });
      assert.deepEqual(await body(await fetch(`${url}?${QUERY}&elder_id=nope`)), {
        status: 400,
        code: 'INVALID_ELDER_ID',
      });
    }
  );
});

test('other roles are refused', async () => {
  await withRouter(
    { role: 'nurse', user_id: CAREGIVER },
    async () => ({}),
    async (url) => {
      assert.deepEqual(await body(await fetch(`${url}?${QUERY}`)), {
        status: 403,
        code: 'FORBIDDEN',
      });
    }
  );
});

test('route chain: validation, then share_location consent for caregivers; no gate (read-only)', () => {
  const router = createWayHomeRouter({});
  const names = router.stack.find((l) => l.route?.path === '/route').route.stack.map((l) => l.name);
  assert.deepEqual(names.slice(0, 1), ['parseRouteRequest']);
  assert.ok(!names.includes('requireMobileClientAuthorization'));
  assert.equal(names.at(-1), 'route');
});

test('coordinate parser: finite, in range, never empty', () => {
  assert.equal(parseCoordinate('30.5', 'lat', -90, 90), 30.5);
  assert.equal(parseCoordinate('-180', 'lng', -180, 180), -180);
  for (const bad of [undefined, '', 'x', 'NaN', 'Infinity', '91']) {
    assert.throws(
      () => parseCoordinate(bad, 'lat', -90, 90),
      (e) => e.status === 400 && e.code === 'INVALID_COORDINATES'
    );
  }
});
