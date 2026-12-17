// Mobile-gate coverage for DEMO-3 caregiver writes.
//
// SCOPE (decision D1): the gate covers DEMO-3 routes only. The DEMO-2 and
// DEMO-4 caregiver-reachable writes below are documented scope exceptions; they
// are NOT protected by this gate and this file must never be read as saying
// every caregiver write across the merged demos is protected.
//
// BASELINE-TO-FINAL TRANSITION: GATE_PHASE was 'pre-client-type' (every family
// token got 403 MOBILE_CLIENT_AUTHORIZATION_UNAVAILABLE and any client_type claim
// was ignored). The client_type commit flipped it to 'client-type' and replaced
// the expectations below in the same diff: a signed web claim now gets
// 403 WEB_PORTAL_READ_ONLY, mobile and legacy (no claim) tokens pass the gate.
// The feature-detection test fails if the constant disagrees with jwt.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { verifyAccessToken } from '../src/infra/jwt.js';
import { requireMobileClientAuthorization } from '../src/middleware/rbac.js';
import { withApp } from './helpers/app-harness.js';
import { collectRoutes } from './helpers/route-stacks.js';
import {
  ADMIN,
  CAREGIVER,
  ELDER,
  FAMILY_FIXTURES,
  FORGED_HEADERS,
  OTHER_ELDER,
  TEST_ACCESS_SECRET,
  THING,
  signAccessFixture,
} from './helpers/fixture-tokens.js';

export const GATE_PHASE = 'client-type';

const GATE = 'requireMobileClientAuthorization';

// Every non-GET DEMO-3 route and how it is guarded. `gate: 'chain'` means the
// gate is a route-level middleware directly after the role check.
// `gate: 'none'` routes are named exceptions; each is removed by the stage noted.
const NON_GET_ROUTES = [
  { key: 'POST /api/reminders', gate: 'chain' },
  { key: 'PATCH /api/reminders/:reminderId', gate: 'chain' },
  { key: 'DELETE /api/reminders/:reminderId', gate: 'chain' },
  { key: 'POST /api/reminders/:reminderId/log-dose', gate: 'chain' },
  { key: 'PATCH /api/reminders/:reminderId/refill', gate: 'chain' },
  { key: 'POST /api/appointments', gate: 'chain' },
  { key: 'PATCH /api/appointments/:id', gate: 'chain' },
  { key: 'PATCH /api/appointments/:id/cancel', gate: 'chain' },
  { key: 'POST /api/hospitals', gate: 'chain' },
  { key: 'PUT /api/hospitals/:hospitalId', gate: 'chain' },
  { key: 'DELETE /api/hospitals/:hospitalId', gate: 'chain' },
  { key: 'PUT /api/elders/:elderId/medical-card', gate: 'chain' },
  { key: 'POST /api/reminders/scan-box', gate: 'chain' },
  // Named exceptions (not yet gated at route level).
  { key: 'POST /api/locations/log', gate: 'chain' },
  { key: 'PATCH /api/notifications/read-all', gate: 'chain' },
  // Elder-own update or Family Mobile with an approved share_location link.
  {
    key: 'PUT /api/elders/:elderId/home-address',
    gate: 'chain',
  },
  {
    key: 'POST /api/checkins',
    gate: 'none',
    reason: 'caregivers refused inline with CAREGIVER_CHECKIN_NOT_PERMITTED',
  },
];

// DEMO-2 / DEMO-4 caregiver-reachable writes: scope exceptions (files untouched).
export const OUT_OF_SCOPE_CAREGIVER_WRITES = [
  'POST /api/family/link-request',
  'PUT /api/family/permissions',
  'PATCH /api/emergency/:eventId',
  'POST /api/elders/:elderId/emergency-contacts',
  'PUT /api/elders/:elderId/emergency-contacts/order',
  'DELETE /api/elders/:elderId/emergency-contacts/:contactId',
];

test('gate phase constant matches whether verifyAccessToken exposes client_type', () => {
  const token = signAccessFixture({ userId: CAREGIVER, role: 'family', clientType: 'web' });
  const claims = verifyAccessToken(token, TEST_ACCESS_SECRET);
  const carriesClientType = Object.hasOwn(claims, 'client_type');
  assert.equal(
    GATE_PHASE,
    carriesClientType ? 'client-type' : 'pre-client-type',
    'GATE_PHASE is out of sync with src/infra/jwt.js'
  );
});

test('inventory: every non-GET DEMO-3 route is classified and gate placement is correct', async () => {
  const routes = (await collectRoutes()).filter((r) => r.method !== 'GET');
  const keys = routes.map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(keys, NON_GET_ROUTES.map((r) => r.key).sort());

  for (const spec of NON_GET_ROUTES) {
    const route = routes.find((r) => `${r.method} ${r.path}` === spec.key);
    const gateIndex = route.chain.indexOf(GATE);
    if (spec.gate === 'chain') {
      // [role check, gate, ...]: the gate is the first route-level middleware
      // after the role check, before any lookup, consent or validation.
      assert.equal(gateIndex, 1, `${spec.key}: gate must directly follow the role check`);
    } else {
      assert.equal(
        gateIndex,
        -1,
        `${spec.key}: listed as ungated but has the gate (${spec.reason})`
      );
    }
  }
});

test('scope exceptions: DEMO-2/4 caregiver writes are listed and not claimed as gated', async () => {
  for (const key of OUT_OF_SCOPE_CAREGIVER_WRITES) {
    assert.ok(!NON_GET_ROUTES.some((r) => r.key === key), `${key} must not be classified as gated`);
  }
  assert.equal(OUT_OF_SCOPE_CAREGIVER_WRITES.length, 6);
});

const GATED_CHAIN_REQUESTS = NON_GET_ROUTES.filter((r) => r.gate === 'chain').map((r) => {
  const [method, template] = r.key.split(' ');
  const path = template
    .replace(':reminderId', THING)
    .replace(':hospitalId', THING)
    .replace(':elderId', ELDER)
    .replace(':id', THING);
  const body = method === 'DELETE' ? undefined : { elder_id: ELDER, user_id: ELDER };
  return { method, path, body, key: r.key };
});

test('client-type phase: web and forged-web tokens are refused by the gate on every gated route', async () => {
  assert.equal(GATE_PHASE, 'client-type');
  await withApp(async (call) => {
    for (const name of ['family-web', 'family-forged']) {
      for (const { method, path, body, key } of GATED_CHAIN_REQUESTS) {
        const forged = name === 'family-forged';
        const response = await call(method, path, {
          fixture: FAMILY_FIXTURES[name],
          headers: forged ? FORGED_HEADERS : {},
          body: forged && body ? { ...body, client: 'mobile', client_type: 'mobile' } : body,
        });
        assert.equal(response.status, 403, `${name} ${key}`);
        assert.equal(response.payload.error.code, 'WEB_PORTAL_READ_ONLY', `${name} ${key}`);
      }
    }
  });
});

test('client-type phase: the retired gate code is gone from every gated route', async () => {
  await withApp(async (call) => {
    for (const { method, path, body, key } of GATED_CHAIN_REQUESTS) {
      const response = await call(method, path, { fixture: FAMILY_FIXTURES['family-web'], body });
      assert.notEqual(
        response.payload?.error?.code,
        'MOBILE_CLIENT_AUTHORIZATION_UNAVAILABLE',
        key
      );
    }
  });
});

test('client-type phase: mobile and legacy fixtures pass the gate itself', () => {
  for (const name of ['family-mobile', 'family-legacy']) {
    const claims = verifyAccessToken(signAccessFixture(FAMILY_FIXTURES[name]), TEST_ACCESS_SECRET);
    let received = 'not-called';
    requireMobileClientAuthorization({ user: claims }, {}, (error) => {
      received = error;
    });
    assert.equal(received, undefined, name);
    assert.equal(claims.client_type, 'mobile', name);
  }
  // Past the gate, DB-backed consent runs; that path is covered by the live
  // integration test (tests/demo-3.integration.test.js).
});

test('client-type phase: an unknown client_type claim is an invalid token (401)', async () => {
  await withApp(async (call) => {
    const token = signAccessFixture({ userId: CAREGIVER, role: 'family', clientType: 'desktop' });
    const response = await call('POST', '/api/appointments', { token, body: { elder_id: ELDER } });
    assert.equal(response.status, 401);
    assert.equal(response.payload.error.code, 'UNAUTHORIZED');
  });
});

test('baseline: elder and admin callers are refused before the gate on caregiver-only routes', async () => {
  await withApp(async (call) => {
    for (const { method, path, body, key } of GATED_CHAIN_REQUESTS) {
      // Elders may log their own doses and locations, mark their own notifications read,
      // and update their own home address, so these are not role-refused.
      const elderMayReachRoute = [
        'log-dose',
        '/locations/log',
        '/notifications/read-all',
        '/elders/:elderId/home-address',
      ].some((part) => key.includes(part));
      if (!elderMayReachRoute) {
        const elder = await call(method, path, {
          fixture: { userId: ELDER, role: 'elder' },
          body,
        });
        assert.equal(elder.status, 403, `elder ${key}`);
        assert.equal(elder.payload.error.code, 'FORBIDDEN', `elder ${key}`);
      }
      const admin = await call(method, path, { fixture: { userId: ADMIN, role: 'admin' }, body });
      assert.equal(admin.status, 403, `admin ${key}`);
      assert.equal(admin.payload.error.code, 'FORBIDDEN', `admin ${key}`);
    }
  });
});

test('baseline: inline-refused routes keep their current codes', async () => {
  await withApp(async (call) => {
    const family = { userId: CAREGIVER, role: 'family' };
    const checkin = await call('POST', '/api/checkins', {
      fixture: family,
      body: { user_id: ELDER, mood: 'happy' },
    });
    assert.equal(checkin.status, 403);
    assert.equal(checkin.payload.error.code, 'CAREGIVER_CHECKIN_NOT_PERMITTED');

    const readAll = await call('PATCH', '/api/notifications/read-all', {
      fixture: FAMILY_FIXTURES['family-web'],
      body: { elder_id: ELDER },
    });
    assert.equal(readAll.status, 403);
    assert.equal(readAll.payload.error.code, 'WEB_PORTAL_READ_ONLY');

    const homeAddress = await call('PUT', `/api/elders/${ELDER}/home-address`, {
      fixture: FAMILY_FIXTURES['family-web'],
      body: {},
    });
    assert.equal(homeAddress.status, 403);
    assert.equal(homeAddress.payload.error.code, 'WEB_PORTAL_READ_ONLY');
  });
});

test('scan-box is gated: web is refused, mobile reaches elder-id validation', async () => {
  await withApp(async (call) => {
    const web = await call('POST', '/api/reminders/scan-box', {
      fixture: FAMILY_FIXTURES['family-web'],
    });
    assert.equal(web.status, 403);
    assert.equal(web.payload.error.code, 'WEB_PORTAL_READ_ONLY');

    const mobile = await call('POST', '/api/reminders/scan-box', {
      fixture: FAMILY_FIXTURES['family-mobile'],
    });
    assert.equal(mobile.status, 400);
    assert.equal(mobile.payload.error.code, 'INVALID_ELDER_ID');
  });
});

test('createApp stays importable with default routers (used by the inventory helper)', () => {
  assert.equal(typeof createApp, 'function');
  assert.notEqual(OTHER_ELDER, ELDER);
});
