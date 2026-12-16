import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createRemindersRouter } from '../src/features/reminders/reminders-routes.js';
import { createRemindersService } from '../src/features/reminders/reminders-service.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { EVENTS } from '../src/infra/events.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';

async function withRouter(user, service, fn) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/reminders',
    createRemindersRouter({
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
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('elder omitting elder_id lists their own reminders; another elder id is refused', async () => {
  const calls = [];
  const service = {
    getReminders: async (elderId, date) => {
      calls.push([elderId, date]);
      return [];
    },
  };
  await withRouter({ role: 'elder', user_id: ELDER }, service, async (base) => {
    const own = await fetch(`${base}/api/reminders?date=2026-01-02`);
    assert.equal(own.status, 200);
    assert.deepEqual(calls, [[ELDER, '2026-01-02']]);

    const other = await fetch(`${base}/api/reminders?elder_id=${OTHER}`);
    assert.equal(other.status, 403);
    assert.equal(calls.length, 1);
  });
});

test('a caregiver still has to name the elder (no self-defaulting)', async () => {
  await withRouter({ role: 'family', user_id: CAREGIVER }, {}, async (base) => {
    const response = await fetch(`${base}/api/reminders`);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_REQUEST');
  });
});

test('scan-box: a web caregiver is refused before the upload is parsed', async () => {
  await withRouter({ role: 'family', user_id: CAREGIVER, client_type: 'web' }, {}, async (base) => {
    const form = new FormData();
    form.set('elder_id', ELDER);
    // Larger than the 4 MB limit: only an unparsed request avoids IMAGE_TOO_LARGE.
    form.set(
      'image',
      new Blob([new Uint8Array(4 * 1024 * 1024 + 1024)], { type: 'image/jpeg' }),
      'box.jpg'
    );
    const response = await fetch(`${base}/api/reminders/scan-box`, {
      method: 'POST',
      body: form,
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'WEB_PORTAL_READ_ONLY');
  });
});

test('publish: emits to the elder and only to repository-selected caregivers', async () => {
  const emitted = [];
  const socket = {
    toElder: (id, event, payload) => emitted.push(['elder', id, event, payload]),
    toCaregiver: (id, event, payload) => emitted.push(['caregiver', id, event, payload]),
  };
  const lookups = [];
  const repo = {
    findMedicationRecipients: async (elderId) => {
      lookups.push(elderId);
      return [{ caregiver_id: 'c1' }, { caregiver_id: 'c2' }];
    },
  };
  const service = createRemindersService({ repo, socket });

  await service.publish(ELDER, EVENTS.REMINDER_SYNCED, { reminder: { reminder_id: 'r1' } });

  assert.deepEqual(lookups, [ELDER]);
  assert.deepEqual(
    emitted.map(([kind, id, event]) => [kind, id, event]),
    [
      ['elder', ELDER, 'reminder_synced'],
      ['caregiver', 'c1', 'reminder_synced'],
      ['caregiver', 'c2', 'reminder_synced'],
    ]
  );
  assert.deepEqual(emitted[0][3], { reminder: { reminder_id: 'r1' } });
});

test('publish: a failing socket or lookup never throws', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const failingSocket = {
      toElder: () => {
        throw new Error('down');
      },
      toCaregiver: () => {
        throw new Error('down');
      },
    };
    const service = createRemindersService({
      repo: { findMedicationRecipients: async () => [{ caregiver_id: 'c1' }] },
      socket: failingSocket,
    });
    await service.publish(ELDER, EVENTS.REMINDER_SYNCED, {});

    const lookupFails = createRemindersService({
      repo: {
        findMedicationRecipients: async () => {
          throw new Error('db');
        },
      },
      socket: { toElder() {}, toCaregiver() {} },
    });
    await lookupFails.publish(ELDER, EVENTS.REMINDER_SYNCED, {});
  } finally {
    console.error = quiet;
  }
});

test('controller emits after the service call, with unchanged event payloads', async () => {
  const events = [];
  const reminder = { reminder_id: 'r1', user_id: ELDER, title: 'Aspirin', remaining_pills: 4 };
  const service = {
    getReminderElder: async () => ({ user_id: ELDER }),
    logDose: async () => ({ reminder, lowStock: true }),
    publish: async (elderId, event, payload) => events.push([elderId, event, payload]),
  };
  await withRouter({ role: 'elder', user_id: ELDER }, service, async (base) => {
    const response = await fetch(
      `${base}/api/reminders/30000000-0000-4000-8000-000000000001/log-dose`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      }
    );
    assert.equal(response.status, 200);
    assert.deepEqual(events, [
      [ELDER, 'reminder_synced', { reminder }],
      [ELDER, 'low_stock_alert', { reminder_id: 'r1', title: 'Aspirin', remaining_pills: 4 }],
    ]);
  });
});
