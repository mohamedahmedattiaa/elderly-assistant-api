import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createHomeAddressRouter } from '../src/features/locations/locations-routes.js';
import { createLocationsRepository } from '../src/features/locations/locations-repository.js';
import { createLocationsService } from '../src/features/locations/locations-service.js';
import { parseHomeAddressInput } from '../src/features/locations/locations-schemas.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';

const code = (body) => {
  try {
    parseHomeAddressInput(body);
  } catch (error) {
    assert.equal(error.status, 400);
    assert.ok(error.messageAr && error.messageEn);
    return error.code;
  }
  return null;
};

test('partial updates: any subset is accepted and only supplied fields are returned', () => {
  assert.deepEqual(parseHomeAddressInput({ home_address: '14 Gala St' }), {
    home_address: '14 Gala St',
  });
  assert.deepEqual(parseHomeAddressInput({ home_latitude: 30.1, home_longitude: 31.3 }), {
    home_latitude: 30.1,
    home_longitude: 31.3,
  });
  assert.deepEqual(
    parseHomeAddressInput({ home_address: 'x', home_latitude: 0, home_longitude: 0 }),
    { home_address: 'x', home_latitude: 0, home_longitude: 0 }
  );
});

test('explicit null clears a field (existing contract); omitted fields are untouched', () => {
  assert.deepEqual(parseHomeAddressInput({ home_address: null }), { home_address: null });
  assert.deepEqual(parseHomeAddressInput({ home_latitude: null, home_longitude: null }), {
    home_latitude: null,
    home_longitude: null,
  });
  assert.equal(Object.hasOwn(parseHomeAddressInput({ home_address: 'x' }), 'home_latitude'), false);
});

test('latitude and longitude must be sent together', () => {
  assert.equal(code({ home_latitude: 30 }), 'INVALID_HOME_COORDINATES');
  assert.equal(code({ home_longitude: 31 }), 'INVALID_HOME_COORDINATES');
  assert.equal(code({ home_address: 'x', home_latitude: null }), 'INVALID_HOME_COORDINATES');
});

test('an empty update is refused instead of wiping the address', () => {
  assert.equal(code({}), 'NO_FIELDS_TO_UPDATE');
  assert.equal(code(undefined), 'NO_FIELDS_TO_UPDATE');
  assert.equal(code({ unrelated: 1 }), 'NO_FIELDS_TO_UPDATE');
});

test('range, type and non-finite values are rejected with the established codes', () => {
  assert.equal(code({ home_latitude: 91, home_longitude: 0 }), 'INVALID_HOME_LATITUDE');
  assert.equal(code({ home_latitude: -91, home_longitude: 0 }), 'INVALID_HOME_LATITUDE');
  assert.equal(code({ home_latitude: '30', home_longitude: 0 }), 'INVALID_HOME_LATITUDE');
  assert.equal(code({ home_latitude: Number.NaN, home_longitude: 0 }), 'INVALID_HOME_LATITUDE');
  assert.equal(code({ home_latitude: Infinity, home_longitude: 0 }), 'INVALID_HOME_LATITUDE');
  assert.equal(code({ home_latitude: 0, home_longitude: 181 }), 'INVALID_HOME_LONGITUDE');
  assert.equal(code({ home_latitude: 0, home_longitude: -Infinity }), 'INVALID_HOME_LONGITUDE');
  assert.equal(code({ home_address: 5 }), 'INVALID_HOME_ADDRESS');
  assert.equal(code({ home_address: 'a'.repeat(256) }), 'INVALID_HOME_ADDRESS');
  assert.equal(code({ home_address: 'a'.repeat(255) }), null);
  assert.equal(code({ home_latitude: 90, home_longitude: -180 }), null);
});

test('repository: only supplied columns are updated, with bound parameters', async () => {
  const calls = [];
  const repo = createLocationsRepository({
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ user_id: ELDER }], rowCount: 1 };
    },
  });

  await repo.updateHomeAddress(ELDER, { home_address: 'x' });
  assert.match(calls[0].sql, /SET home_address = \$1\s+WHERE user_id = \$2/);
  assert.deepEqual(calls[0].params, ['x', ELDER]);

  await repo.updateHomeAddress(ELDER, { home_latitude: 30, home_longitude: 31 });
  assert.match(calls[1].sql, /SET home_latitude = \$1, home_longitude = \$2\s+WHERE user_id = \$3/);
  assert.doesNotMatch(calls[1].sql.split('RETURNING')[0], /home_address/);
  assert.deepEqual(calls[1].params, [30, 31, ELDER]);

  await repo.updateHomeAddress(ELDER, {
    home_address: null,
    home_latitude: null,
    home_longitude: null,
  });
  assert.deepEqual(calls[2].params, [null, null, null, ELDER]);
});

test('service: GET keeps the { home: {...} } shape; unknown elder is 404', async () => {
  const row = {
    user_id: ELDER,
    home_address: '14 Gala St',
    home_latitude: 30.1,
    home_longitude: 31.3,
  };
  const service = createLocationsService({
    repo: { findHomeAddress: async (id) => (id === ELDER ? row : null) },
  });

  assert.deepEqual(await service.getHomeAddress(ELDER), { home: row });
  assert.deepEqual(Object.keys((await service.getHomeAddress(ELDER)).home), [
    'user_id',
    'home_address',
    'home_latitude',
    'home_longitude',
  ]);
  await assert.rejects(
    service.getHomeAddress(OTHER),
    (e) => e.status === 404 && e.code === 'ELDER_NOT_FOUND'
  );
});

test('service: PUT returns the message and the updated home; unknown elder is 404', async () => {
  const service = createLocationsService({
    repo: {
      updateHomeAddress: async (id, update) =>
        id === ELDER ? { user_id: ELDER, home_address: update.home_address ?? 'kept' } : null,
    },
  });
  assert.deepEqual(await service.updateHomeAddress(ELDER, { home_address: 'new' }), {
    message: 'Home address updated successfully',
    home: { user_id: ELDER, home_address: 'new' },
  });
  await assert.rejects(
    service.updateHomeAddress(OTHER, { home_address: 'x' }),
    (e) => e.status === 404 && e.code === 'ELDER_NOT_FOUND'
  );
});

async function withRouter(user, service, fn) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/elders',
    createHomeAddressRouter({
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
    await fn(`http://127.0.0.1:${server.address().port}/api/elders`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const put = (url, body) =>
  fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('PUT authorization is unchanged: elders only, and only for their own id', async () => {
  const calls = [];
  const service = {
    updateHomeAddress: async (id, body) => {
      calls.push([id, body]);
      return { message: 'ok', home: {} };
    },
  };

  await withRouter({ role: 'elder', user_id: ELDER }, service, async (base) => {
    const own = await put(`${base}/${ELDER}/home-address`, { home_address: 'x' });
    assert.equal(own.status, 200);
    assert.deepEqual(calls, [[ELDER, { home_address: 'x' }]]);

    const other = await put(`${base}/${OTHER}/home-address`, { home_address: 'x' });
    assert.equal(other.status, 403);
    assert.equal(
      (await other.json()).error.message_en,
      'You can only update your own home address'
    );
    assert.equal(calls.length, 1);
  });

  // Caregivers (mobile or web) are refused by role, so the mobile gate is not involved.
  for (const clientType of ['mobile', 'web', undefined]) {
    await withRouter(
      { role: 'family', user_id: CAREGIVER, client_type: clientType },
      service,
      async (base) => {
        const response = await put(`${base}/${ELDER}/home-address`, { home_address: 'x' });
        assert.equal(response.status, 403);
        assert.equal((await response.json()).error.code, 'FORBIDDEN');
      }
    );
  }
  assert.equal(calls.length, 1);
});

test('PUT through the real service rejects bad input before any database access', async () => {
  const service = createLocationsService({ repo: {} });
  await withRouter({ role: 'elder', user_id: ELDER }, service, async (base) => {
    for (const [body, errorCode] of [
      [{ home_latitude: 30 }, 'INVALID_HOME_COORDINATES'],
      [{ home_latitude: 100, home_longitude: 0 }, 'INVALID_HOME_LATITUDE'],
      [{}, 'NO_FIELDS_TO_UPDATE'],
    ]) {
      const response = await put(`${base}/${ELDER}/home-address`, body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, errorCode);
    }
  });
});

test('GET keeps its { home } response; a family caller still goes through consent', async () => {
  const home = { user_id: ELDER, home_address: 'x', home_latitude: 1, home_longitude: 2 };
  await withRouter(
    { role: 'elder', user_id: ELDER },
    { getHomeAddress: async () => ({ home }) },
    async (base) => {
      const own = await fetch(`${base}/${ELDER}/home-address`);
      assert.equal(own.status, 200);
      assert.deepEqual(await own.json(), { home });

      const other = await fetch(`${base}/${OTHER}/home-address`);
      assert.equal(other.status, 403);
    }
  );
});
