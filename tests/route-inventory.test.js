// Structural inventory of every DEMO-3 route and the order they are mounted in.
// Later stages move code between files; this file proves no route was lost,
// added without review, or re-ordered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRoutes } from './helpers/route-stacks.js';

// method path -> expected number of routes. Update only in the stage that
// intentionally adds or removes a route.
export const EXPECTED_ROUTES = [
  'GET /api/reminders',
  'POST /api/reminders',
  'POST /api/reminders/scan-box',
  'PATCH /api/reminders/:reminderId',
  'DELETE /api/reminders/:reminderId',
  'POST /api/reminders/:reminderId/log-dose',
  'PATCH /api/reminders/:reminderId/refill',
  'GET /api/appointments',
  'POST /api/appointments',
  'PATCH /api/appointments/:id',
  'PATCH /api/appointments/:id/cancel',
  'POST /api/checkins',
  'GET /api/hospitals/saved',
  'POST /api/hospitals',
  'PUT /api/hospitals/:hospitalId',
  'DELETE /api/hospitals/:hospitalId',
  'GET /api/elders/:elderId/medical-card',
  'PUT /api/elders/:elderId/medical-card',
  'GET /api/elders/:elderId/home-address',
  'PUT /api/elders/:elderId/home-address',
  'GET /api/elders/:elderId/weekly-report',
  'GET /api/elders/:elderId/weekly-report/pdf',
  'POST /api/locations/log',
  'GET /api/notifications',
  'PATCH /api/notifications/read-all',
  'GET /api/way-home/route',
].sort();

test('route inventory: DEMO-3 routes are exactly the expected set', async () => {
  const routes = await collectRoutes();
  const actual = routes.map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(actual, EXPECTED_ROUTES);
});

test('route inventory: /api/elders mounts DEMO-4 contacts before DEMO-3 routes', () => {
  const source = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  const contacts = source.indexOf("app.use('/api/elders', emergencyContactsRouter)");
  const medical = source.search(/app\.use\('\/api\/elders', medicalCardRouter/);
  assert.ok(contacts > 0, 'DEMO-4 contacts mount present');
  assert.ok(medical > contacts, 'DEMO-3 /api/elders router mounts after DEMO-4 contacts');
});

test('route inventory: the legacy src/routes/ directory is gone and nothing imports it', () => {
  assert.equal(existsSync(new URL('../src/routes', import.meta.url)), false);

  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.js')) {
        const source = readFileSync(path, 'utf8');
        if (/from\s+['"][^'"]*\/routes\/[^'"]*['"]/.test(source)) offenders.push(path);
      }
    }
  };
  walk(fileURLToPath(new URL('../src', import.meta.url)));
  assert.deepEqual(offenders, []);
});
