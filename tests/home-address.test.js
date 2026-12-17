import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createHomeAddressRouter } from '../src/features/locations/locations-routes.js';
import { createLocationsRepository } from '../src/features/locations/locations-repository.js';
import { createLocationsService } from '../src/features/locations/locations-service.js';
import { parseHomeAddressInput } from '../src/features/locations/locations-schemas.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { createRequireConsent } from '../src/middleware/rbac.js';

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
      findLocationCaregiverIds: async () => [],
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

async function withRouter(user, service, fn, extra = {}) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/elders',
    createHomeAddressRouter({
      service,
      ...extra,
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

// The real lookup returns only approved links; an unapproved or missing link is
// absent, and a caregiver may hold approval without share_location.
const NO_LOCATION_CAREGIVER = '20000000-0000-4000-8000-000000000002';
const UNLINKED_CAREGIVER = '20000000-0000-4000-8000-000000000003';
const UNAPPROVED_CAREGIVER = '20000000-0000-4000-8000-000000000004';

function consentFixture() {
  const lookups = [];
  const links = new Map([
    [`${ELDER}:${CAREGIVER}`, { share_location: true }],
    [`${ELDER}:${NO_LOCATION_CAREGIVER}`, { share_location: false }],
  ]);
  const consent = createRequireConsent({
    findApprovedLink: async (elderId, caregiverId) => {
      lookups.push([elderId, caregiverId]);
      return links.get(`${elderId}:${caregiverId}`) ?? null;
    },
  });
  return { consent, lookups };
}

const recordingService = () => {
  const calls = [];
  return {
    calls,
    updateHomeAddress: async (id, body) => {
      calls.push([id, body]);
      return { message: 'ok', home: {} };
    },
  };
};

test('PUT authorization: elder own id only; mobile caregiver needs an approved share_location link', async () => {
  const { consent, lookups } = consentFixture();
  const service = recordingService();
  const run = (user, fn) => withRouter(user, service, fn, { consent });
  const expectRefused = async (response, code) => {
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, code);
  };

  // Elder: own address only.
  await run({ role: 'elder', user_id: ELDER }, async (base) => {
    assert.equal((await put(`${base}/${ELDER}/home-address`, { home_address: 'x' })).status, 200);
    await expectRefused(
      await put(`${base}/${OTHER}/home-address`, { home_address: 'x' }),
      'FORBIDDEN'
    );
  });
  assert.deepEqual(service.calls, [[ELDER, { home_address: 'x' }]]);
  assert.deepEqual(lookups, [], 'an elder never triggers a caregiver link lookup');

  // Approved mobile caregiver with share_location, including a legacy token with
  // no client_type claim (treated as mobile).
  for (const clientType of ['mobile', undefined]) {
    service.calls.length = 0;
    await run({ role: 'family', user_id: CAREGIVER, client_type: clientType }, async (base) => {
      const response = await put(`${base}/${ELDER}/home-address`, { home_address: 'y' });
      assert.equal(response.status, 200, `client_type ${clientType}`);
    });
    assert.deepEqual(service.calls, [[ELDER, { home_address: 'y' }]]);
  }

  // Everything below must be refused without reaching the service.
  service.calls.length = 0;
  lookups.length = 0;

  // Web caregiver: refused by the mobile gate before any consent lookup.
  await run({ role: 'family', user_id: CAREGIVER, client_type: 'web' }, async (base) => {
    await expectRefused(
      await put(`${base}/${ELDER}/home-address`, { home_address: 'z' }),
      'WEB_PORTAL_READ_ONLY'
    );
  });
  assert.deepEqual(lookups, [], 'the web gate runs before consent');

  // Approved link without share_location.
  await run(
    { role: 'family', user_id: NO_LOCATION_CAREGIVER, client_type: 'mobile' },
    async (base) => {
      const response = await put(`${base}/${ELDER}/home-address`, { home_address: 'z' });
      await expectRefused(response, 'FORBIDDEN');
    }
  );

  // Pending or declined relationships are excluded by the approved-link lookup.
  await run(
    { role: 'family', user_id: UNAPPROVED_CAREGIVER, client_type: 'mobile' },
    async (base) => {
      await expectRefused(
        await put(`${base}/${ELDER}/home-address`, { home_address: 'z' }),
        'FORBIDDEN'
      );
    }
  );

  // No approved link at all (unlinked, pending or declined).
  await run(
    { role: 'family', user_id: UNLINKED_CAREGIVER, client_type: 'mobile' },
    async (base) => {
      await expectRefused(
        await put(`${base}/${ELDER}/home-address`, { home_address: 'z' }),
        'FORBIDDEN'
      );
    }
  );

  // A caregiver linked to one elder cannot reach another elder.
  await run({ role: 'family', user_id: CAREGIVER, client_type: 'mobile' }, async (base) => {
    await expectRefused(
      await put(`${base}/${OTHER}/home-address`, { home_address: 'z' }),
      'FORBIDDEN'
    );
  });

  // Admin tokens are blocked outright.
  await run({ role: 'admin', user_id: CAREGIVER }, async (base) => {
    await expectRefused(
      await put(`${base}/${ELDER}/home-address`, { home_address: 'z' }),
      'FORBIDDEN'
    );
  });

  assert.deepEqual(service.calls, [], 'no refused request reached the service');
});

test('PUT: the elder updated is the one in the URL; a body elder_id cannot retarget it', async () => {
  const { consent } = consentFixture();
  const service = recordingService();
  await withRouter(
    { role: 'family', user_id: CAREGIVER, client_type: 'mobile' },
    service,
    async (base) => {
      // The caregiver is linked to ELDER only; naming OTHER in the body changes nothing.
      const response = await put(`${base}/${ELDER}/home-address`, {
        elder_id: OTHER,
        user_id: OTHER,
        home_address: 'x',
      });
      assert.equal(response.status, 200);
    },
    { consent }
  );
  assert.equal(service.calls.length, 1);
  assert.equal(service.calls[0][0], ELDER);
});

// A stateful stand-in for elder_user that applies the UPDATE the real repository
// builds, so the partial-update behaviour is exercised through route, service and
// repository together (the live suite repeats it against PostgreSQL).
function statefulElderRow(initial) {
  const row = { user_id: ELDER, ...initial };
  const query = async (sql, values) => {
    const assignments = [...sql.split('WHERE')[0].matchAll(/(\w+) = \$(\d+)/g)];
    for (const [, column, index] of assignments) row[column] = values[Number(index) - 1];
    return { rows: [{ ...row }] };
  };
  return { row, repo: createLocationsRepository({ query }) };
}

test('PUT partial updates: address-only keeps the coordinates, coordinates-only keep the address', async () => {
  const { consent } = consentFixture();
  const { row, repo } = statefulElderRow({
    home_address: '14 Gala St',
    home_latitude: 30.1,
    home_longitude: 31.3,
  });
  const service = createLocationsService({ repo });
  const caregiver = { role: 'family', user_id: CAREGIVER, client_type: 'mobile' };

  await withRouter(
    caregiver,
    service,
    async (base) => {
      const addressOnly = await put(`${base}/${ELDER}/home-address`, { home_address: '2 Nile Rd' });
      assert.equal(addressOnly.status, 200);
      assert.deepEqual(
        [row.home_address, row.home_latitude, row.home_longitude],
        ['2 Nile Rd', 30.1, 31.3]
      );

      const coordsOnly = await put(`${base}/${ELDER}/home-address`, {
        home_latitude: 29.9,
        home_longitude: 31.2,
      });
      assert.equal(coordsOnly.status, 200);
      assert.deepEqual(
        [row.home_address, row.home_latitude, row.home_longitude],
        ['2 Nile Rd', 29.9, 31.2]
      );
    },
    { consent }
  );
});

test('PUT rejects non-finite and out-of-range coordinates without touching the row', async () => {
  // NaN and Infinity cannot be encoded in JSON (JSON.stringify turns them into null),
  // so they are checked at the parser, where a direct caller could still pass them.
  for (const value of [NaN, Infinity, -Infinity, '30', 'NaN', 'Infinity', {}, [], true]) {
    assert.equal(
      code({ home_latitude: value, home_longitude: 31 }),
      'INVALID_HOME_LATITUDE',
      String(value)
    );
    assert.equal(
      code({ home_latitude: 30, home_longitude: value }),
      'INVALID_HOME_LONGITUDE',
      String(value)
    );
  }
  for (const [lat, lng] of [
    [90.0001, 0],
    [-90.0001, 0],
    [0, 180.0001],
    [0, -180.0001],
  ]) {
    assert.notEqual(code({ home_latitude: lat, home_longitude: lng }), null);
  }

  // Over HTTP: malformed JSON (a literal NaN) and string values never reach the service.
  const { consent } = consentFixture();
  const service = recordingService();
  await withRouter(
    { role: 'family', user_id: CAREGIVER, client_type: 'mobile' },
    service,
    async (base) => {
      const raw = await fetch(`${base}/${ELDER}/home-address`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{"home_latitude": NaN, "home_longitude": 31}',
      });
      assert.equal(raw.status, 400);
    },
    { consent }
  );
  assert.deepEqual(service.calls, []);

  const real = createLocationsService({ repo: {} });
  await withRouter({ role: 'elder', user_id: ELDER }, real, async (base) => {
    for (const body of [
      { home_latitude: 'NaN', home_longitude: 31 },
      { home_latitude: 30, home_longitude: 'Infinity' },
    ]) {
      const response = await put(`${base}/${ELDER}/home-address`, body);
      assert.equal(response.status, 400);
    }
  });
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
