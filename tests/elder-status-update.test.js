import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createCheckinsRouter } from '../src/features/checkins/checkins-routes.js';
import { createCheckinsService } from '../src/features/checkins/checkins-service.js';
import { createHomeAddressRouter } from '../src/features/locations/locations-routes.js';
import { createLocationsService } from '../src/features/locations/locations-service.js';
import { createRemindersRouter } from '../src/features/reminders/reminders-routes.js';
import { createRemindersService } from '../src/features/reminders/reminders-service.js';
import { errorHandler } from '../src/middleware/error-handler.js';

// elder_status_update: { elder_id, status, mood, updated_at }. The status and mood
// values for dose logs and home-address changes are implementation decisions, not
// values defined by the original requirements.

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';
const REMINDER = '30000000-0000-4000-8000-000000000001';
const STATUS = 'elder_status_update';

function recordingSocket({ failing = false } = {}) {
  const log = [];
  const send = (kind) => (id, event, payload) => {
    if (failing) throw new Error('socket down');
    log.push({ kind, id, event, payload });
  };
  return {
    log,
    statusEvents: () => log.filter((entry) => entry.event === STATUS),
    toElder: send('elder'),
    toCaregiver: send('caregiver'),
  };
}

async function serve(mount, router, user) {
  const app = express();
  app.use(express.json());
  app.use(
    mount,
    router((req, _res, next) => {
      req.user = user;
      next();
    })
  );
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const send = (url, method, body) =>
  fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

// ---------------------------------------------------------------- check-in

async function withCheckins(repoOverrides, user, fn) {
  const socket = recordingSocket();
  const repo = {
    elderExists: async (id) => id === ELDER,
    insertCheckin: async (_id, data) => ({
      mood: data.mood,
      created_at: '2026-02-03T04:05:06.000Z',
    }),
    findDailySummaryCaregiverIds: async () => ['c1'],
    ...repoOverrides,
  };
  const service = createCheckinsService({ repo, socket });
  const app = await serve(
    '/api/checkins',
    (authMiddleware) => createCheckinsRouter({ service, authMiddleware }),
    user
  );
  try {
    await fn(`${app.base}/api/checkins`, socket);
  } finally {
    await app.close();
  }
}

test('check-in: emits checked_in with the recorded mood and created_at', async () => {
  await withCheckins({}, { role: 'elder', user_id: ELDER }, async (url, socket) => {
    const response = await send(url, 'POST', { mood: 'happy' });
    assert.equal(response.status, 201);
    const payload = {
      elder_id: ELDER,
      status: 'checked_in',
      mood: 'happy',
      updated_at: '2026-02-03T04:05:06.000Z',
    };
    assert.deepEqual(socket.statusEvents(), [
      { kind: 'elder', id: ELDER, event: STATUS, payload },
      { kind: 'caregiver', id: 'c1', event: STATUS, payload },
    ]);
  });
});

test('check-in: failed or refused check-ins emit nothing', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const cases = [
      [{}, { role: 'elder', user_id: ELDER }, { user_id: OTHER, mood: 'happy' }, 403],
      [{}, { role: 'family', user_id: CAREGIVER }, { user_id: ELDER, mood: 'happy' }, 403],
      [
        { elderExists: async () => false },
        { role: 'elder', user_id: ELDER },
        { mood: 'happy' },
        404,
      ],
      [{}, { role: 'elder', user_id: ELDER }, { mood: 'not-a-mood' }, 400],
      [
        {
          insertCheckin: async () => {
            throw new Error('db down');
          },
        },
        { role: 'elder', user_id: ELDER },
        { mood: 'happy' },
        500,
      ],
    ];
    for (const [repo, user, body, status] of cases) {
      await withCheckins(repo, user, async (url, socket) => {
        const response = await send(url, 'POST', body);
        assert.equal(response.status, status);
        assert.deepEqual(socket.log, []);
      });
    }
  } finally {
    console.error = quiet;
  }
});

// ---------------------------------------------------------------- dose log

function doseRepo(reminder, { recipients = ['c1'], failUpdate = false } = {}) {
  let row = { ...reminder };
  return {
    findReminderOwner: async () => ({ user_id: row.user_id }),
    findReminderForUpdate: async () => ({ ...row }),
    findDoseActorName: async () => 'Actor',
    updateDoseStatus: async (_id, _elder, data) => {
      if (failUpdate) throw new Error('db down');
      row = {
        ...row,
        status: data.status,
        remaining_pills: data.remainingPills,
        completed_at: data.status === 'completed' ? new Date('2026-03-04T05:06:07.000Z') : null,
      };
      return { ...row };
    },
    createLowStockNotification: async () => {},
    findMedicationRecipients: async () => recipients.map((caregiver_id) => ({ caregiver_id })),
  };
}

async function withDose(reminder, user, fn, options) {
  const socket = recordingSocket();
  const service = createRemindersService({
    repo: doseRepo(reminder, options),
    transaction: async (work) => work({}),
    socket,
  });
  const app = await serve(
    '/api/reminders',
    (authMiddleware) => createRemindersRouter({ service, authMiddleware }),
    user
  );
  try {
    await fn(`${app.base}/api/reminders/${REMINDER}/log-dose`, socket);
  } finally {
    await app.close();
  }
}

const med = (overrides = {}) => ({
  reminder_id: REMINDER,
  user_id: ELDER,
  type: 'med',
  title: 'Aspirin',
  status: 'pending',
  remaining_pills: 10,
  ...overrides,
});

test('dose log: an elder completing a dose emits took_medicine with null mood and completed_at', async () => {
  await withDose(med(), { role: 'elder', user_id: ELDER }, async (url, socket) => {
    const response = await send(url, 'POST', { status: 'completed' });
    assert.equal(response.status, 200);
    const payload = {
      elder_id: ELDER,
      status: 'took_medicine',
      mood: null,
      updated_at: '2026-03-04T05:06:07.000Z',
    };
    assert.deepEqual(socket.statusEvents(), [
      { kind: 'elder', id: ELDER, event: STATUS, payload },
      { kind: 'caregiver', id: 'c1', event: STATUS, payload },
    ]);
    // reminder_synced is announced first, then the status update.
    assert.deepEqual(
      socket.log.filter((e) => e.kind === 'elder').map((e) => e.event),
      ['reminder_synced', STATUS]
    );
  });
});

test('dose log: a routine reminder completed by the elder emits no elder_status_update', async () => {
  await withDose(
    med({ type: 'routine', remaining_pills: null }),
    { role: 'elder', user_id: ELDER },
    async (url, socket) => {
      assert.equal((await send(url, 'POST', { status: 'completed' })).status, 200);
      assert.deepEqual(socket.statusEvents(), [], 'a routine task is not a medication dose');
      // The ordinary reminder sync still goes out.
      assert.ok(socket.log.some((entry) => entry.event === 'reminder_synced'));
    }
  );
});

test('dose log: only a new completion by the elder reports took_medicine', async () => {
  const elder = { role: 'elder', user_id: ELDER };
  for (const status of ['skipped', 'missed', 'pending']) {
    await withDose(med(), elder, async (url, socket) => {
      assert.equal((await send(url, 'POST', { status })).status, 200);
      assert.deepEqual(socket.statusEvents(), [], `${status} must not report took_medicine`);
    });
  }

  await withDose(med({ status: 'completed' }), elder, async (url, socket) => {
    assert.equal((await send(url, 'POST', { status: 'completed' })).status, 200);
    assert.deepEqual(socket.statusEvents(), [], 'a repeated completion is not a new dose');
  });
});

test('dose log: failed dose logs emit no elder_status_update', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const elder = { role: 'elder', user_id: ELDER };

    await withDose(med({ remaining_pills: 0 }), elder, async (url, socket) => {
      const response = await send(url, 'POST', { status: 'completed' });
      assert.equal(response.status, 409);
      assert.deepEqual(socket.log, []);
    });

    await withDose(
      med(),
      elder,
      async (url, socket) => {
        assert.equal((await send(url, 'POST', { status: 'completed' })).status, 500);
        assert.deepEqual(socket.log, []);
      },
      { failUpdate: true }
    );

    await withDose(med(), elder, async (url, socket) => {
      assert.equal((await send(url, 'POST', { status: 'bogus' })).status, 400);
      assert.deepEqual(socket.log, []);
    });
  } finally {
    console.error = quiet;
  }
});

// ------------------------------------------------------------ home address

async function withHomeAddress(
  repoOverrides,
  user,
  fn,
  { socket = recordingSocket(), consent } = {}
) {
  const calls = [];
  const repo = {
    updateHomeAddress: async (id, update) => {
      calls.push(['update', id, update]);
      return { user_id: id, ...update };
    },
    findLocationCaregiverIds: async (id) => {
      calls.push(['recipients', id]);
      return ['c1', 'c2'];
    },
    ...repoOverrides,
  };
  const service = createLocationsService({
    repo,
    socket,
    now: () => new Date('2026-04-05T06:07:08.000Z'),
  });
  const app = await serve(
    '/api/elders',
    (authMiddleware) =>
      createHomeAddressRouter({ service, authMiddleware, ...(consent && { consent }) }),
    user
  );
  try {
    await fn(`${app.base}/api/elders/${ELDER}/home-address`, socket, calls);
  } finally {
    await app.close();
  }
}

test('home address: a successful update emits address_updated with null mood', async () => {
  await withHomeAddress({}, { role: 'elder', user_id: ELDER }, async (url, socket, calls) => {
    const response = await send(url, 'PUT', { home_address: '14 Gala St' });
    assert.equal(response.status, 200);
    const payload = {
      elder_id: ELDER,
      status: 'address_updated',
      mood: null,
      updated_at: '2026-04-05T06:07:08.000Z',
    };
    assert.deepEqual(socket.statusEvents(), [
      { kind: 'elder', id: ELDER, event: STATUS, payload },
      { kind: 'caregiver', id: 'c1', event: STATUS, payload },
      { kind: 'caregiver', id: 'c2', event: STATUS, payload },
    ]);
    assert.deepEqual(calls[1], ['recipients', ELDER]);
  });
});

test('home address: an approved caregiver update is saved but emits nothing', async () => {
  const caregiver = { role: 'family', user_id: CAREGIVER };
  await withHomeAddress(
    {},
    caregiver,
    async (url, socket, calls) => {
      const response = await send(url, 'PUT', { home_address: '9 Care St' });
      assert.equal(response.status, 200);
      assert.deepEqual(calls, [['update', ELDER, { home_address: '9 Care St' }]]);
      assert.deepEqual(socket.statusEvents(), []);
    },
    { consent: () => (_req, _res, next) => next() }
  );
});

test('home address: caregiver recipients come from approved share_location links only', async () => {
  const queries = [];
  const { createLocationsRepository } =
    await import('../src/features/locations/locations-repository.js');
  const repo = createLocationsRepository({
    query: async (sql, values) => {
      queries.push({ sql, values });
      return { rows: [{ caregiver_id: 'c9' }] };
    },
  });
  assert.deepEqual(await repo.findLocationCaregiverIds(ELDER), ['c9']);
  assert.deepEqual(queries[0].values, [ELDER]);
  assert.match(queries[0].sql, /consent_status = 'approved'/);
  assert.match(queries[0].sql, /share_location = TRUE/);
  assert.match(queries[0].sql, /user_id = \$1/);
});

test('home address: refused or failed updates emit nothing', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const elder = { role: 'elder', user_id: ELDER };
    const cases = [
      [{}, { role: 'family', user_id: CAREGIVER, client_type: 'web' }, { home_address: 'x' }, 403],
      [{}, { role: 'elder', user_id: OTHER }, { home_address: 'x' }, 403],
      [{}, elder, {}, 400],
      [{}, elder, { home_latitude: 30 }, 400],
      [{ updateHomeAddress: async () => null }, elder, { home_address: 'x' }, 404],
      [
        {
          updateHomeAddress: async () => {
            throw new Error('db down');
          },
        },
        elder,
        { home_address: 'x' },
        500,
      ],
    ];
    for (const [repo, user, body, status] of cases) {
      await withHomeAddress(repo, user, async (url, socket) => {
        const response = await send(url, 'PUT', body);
        assert.equal(response.status, status);
        assert.deepEqual(socket.log, []);
      });
    }
  } finally {
    console.error = quiet;
  }
});

test('home address: a socket or recipient-lookup failure never fails the saved update', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const elder = { role: 'elder', user_id: ELDER };
    await withHomeAddress(
      {},
      elder,
      async (url) => {
        assert.equal((await send(url, 'PUT', { home_address: 'x' })).status, 200);
      },
      { socket: recordingSocket({ failing: true }) }
    );
    await withHomeAddress(
      {
        findLocationCaregiverIds: async () => {
          throw new Error('db down');
        },
      },
      elder,
      async (url, socket) => {
        assert.equal((await send(url, 'PUT', { home_address: 'x' })).status, 200);
        // The elder was already notified; the lookup failure is contained.
        assert.equal(socket.statusEvents().length, 1);
      }
    );
  } finally {
    console.error = quiet;
  }
});
