// Baseline of status/code pairs for DB-free requests. Later stages that
// restructure a feature must keep every row green; a row changes only in the
// stage that is documented to change it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withApp } from './helpers/app-harness.js';
import { ADMIN, CAREGIVER, ELDER, OTHER_ELDER, THING } from './helpers/fixture-tokens.js';

const family = { userId: CAREGIVER, role: 'family' };
const familyWeb = { ...family, clientType: 'web' };
const elder = { userId: ELDER, role: 'elder' };
const admin = { userId: ADMIN, role: 'admin' };

const CASES = [
  ['unauthenticated reminders list', 'GET', '/api/reminders', null, undefined, 401, 'UNAUTHORIZED'],
  ['admin blocked from reminders', 'GET', '/api/reminders', admin, undefined, 403, 'FORBIDDEN'],
  [
    'reminders bad elder id',
    'GET',
    '/api/reminders?elder_id=nope',
    elder,
    undefined,
    400,
    'INVALID_REQUEST',
  ],
  [
    'appointments bad elder id',
    'GET',
    '/api/appointments?elder_id=nope',
    elder,
    undefined,
    400,
    'INVALID_ELDER_ID',
  ],
  [
    'hospitals bad elder id',
    'GET',
    '/api/hospitals/saved?elder_id=nope',
    elder,
    undefined,
    400,
    'INVALID_ELDER_ID',
  ],
  [
    'notifications bad elder id',
    'GET',
    '/api/notifications?elder_id=nope',
    elder,
    undefined,
    400,
    'INVALID_ELDER_ID',
  ],
  ['unknown locations path', 'GET', '/api/locations/x', elder, undefined, 404, 'NOT_FOUND'],
  [
    'location log for another elder',
    'POST',
    '/api/locations/log',
    elder,
    { user_id: OTHER_ELDER },
    403,
    'FORBIDDEN',
  ],
  [
    'location log bad context',
    'POST',
    '/api/locations/log',
    elder,
    { user_id: ELDER, context: 'bad' },
    400,
    'INVALID_LOCATION_DATA',
  ],
  [
    'medical card bad elder id',
    'GET',
    '/api/elders/nope/medical-card',
    elder,
    undefined,
    400,
    'INVALID_REQUEST',
  ],
  [
    'home address PUT by Family Web',
    'PUT',
    `/api/elders/${ELDER}/home-address`,
    familyWeb,
    {},
    403,
    'WEB_PORTAL_READ_ONLY',
  ],
  [
    'home address PUT for another elder',
    'PUT',
    `/api/elders/${OTHER_ELDER}/home-address`,
    elder,
    {},
    403,
    'FORBIDDEN',
  ],
  [
    'way-home without coordinates',
    'GET',
    '/api/way-home/route',
    elder,
    undefined,
    400,
    'INVALID_COORDINATES',
  ],
  [
    'check-in bad mood',
    'POST',
    '/api/checkins',
    elder,
    { user_id: ELDER, mood: 'bad' },
    400,
    'INVALID_MOOD',
  ],
  ['unauthenticated check-in', 'POST', '/api/checkins', null, {}, 401, 'UNAUTHORIZED'],
  [
    'admin blocked from log-dose',
    'POST',
    `/api/reminders/${THING}/log-dose`,
    admin,
    {},
    403,
    'FORBIDDEN',
  ],
  ['elder blocked from hospital create', 'POST', '/api/hospitals', elder, {}, 403, 'FORBIDDEN'],
];

test('error contract: DB-free status and code baseline', async () => {
  await withApp(async (call) => {
    for (const [name, method, path, fixture, body, status, code] of CASES) {
      const response = await call(method, path, { fixture: fixture ?? undefined, body });
      assert.equal(response.status, status, `${name}: status`);
      assert.equal(response.payload?.error?.code, code, `${name}: code`);
    }
  });
});
