import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createNotificationsController } from '../src/features/notifications/notifications-controller.js';
import { createNotificationsRepository } from '../src/features/notifications/notifications-repository.js';
import { createNotificationsRouter } from '../src/features/notifications/notifications-routes.js';
import { createNotificationsService } from '../src/features/notifications/notifications-service.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';

function recordingQuery(rows = []) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    return { rows, rowCount: rows.length };
  };
  query.calls = calls;
  return query;
}

async function withRouter(user, query, fn) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/notifications',
    createNotificationsRouter({
      query,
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
    await fn(`http://127.0.0.1:${server.address().port}/api/notifications`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const patch = (url, body) =>
  fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('elder list: every category maps to its notification types, scoped to the elder', async () => {
  const query = recordingQuery([{ notification_id: 'n1' }]);
  await withRouter({ role: 'elder', user_id: ELDER }, query, async (base) => {
    const expected = {
      all: null,
      meds: ['med', 'stock'],
      sos: ['sos'],
      daily: ['day', 'reassure'],
    };
    for (const [category, types] of Object.entries(expected)) {
      query.calls.length = 0;
      const response = await fetch(`${base}?elder_id=${ELDER}&category=${category}`);
      assert.equal(response.status, 200, category);
      assert.deepEqual(await response.json(), { notifications: [{ notification_id: 'n1' }] });
      assert.equal(query.calls.length, 1);
      assert.equal(query.calls[0].params[0], ELDER);
      if (types) {
        assert.deepEqual(query.calls[0].params[1], types);
        assert.match(query.calls[0].sql, /type = ANY\(\$2::varchar\[\]\)/);
      } else {
        assert.equal(query.calls[0].params.length, 1);
      }
    }

    // The default category is "all".
    query.calls.length = 0;
    await fetch(`${base}?elder_id=${ELDER}`);
    assert.equal(query.calls[0].params.length, 1);
  });
});

test('list: invalid category, malformed id and another elder are refused before any query', async () => {
  const query = recordingQuery();
  await withRouter({ role: 'elder', user_id: ELDER }, query, async (base) => {
    const category = await fetch(`${base}?elder_id=${ELDER}&category=nope`);
    assert.equal(category.status, 400);
    assert.equal((await category.json()).error.code, 'INVALID_CATEGORY');

    const malformed = await fetch(`${base}?elder_id=nope`);
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, 'INVALID_ELDER_ID');

    const other = await fetch(`${base}?elder_id=${OTHER}`);
    assert.equal(other.status, 403);
    assert.equal((await other.json()).error.code, 'FORBIDDEN');
  });
  assert.equal(query.calls.length, 0);
});

test('read-all: an elder marks only their own unread notifications as read', async () => {
  const query = recordingQuery([{ notification_id: 'n1' }, { notification_id: 'n2' }]);
  await withRouter({ role: 'elder', user_id: ELDER }, query, async (base) => {
    const response = await patch(`${base}/read-all`, { elder_id: ELDER });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      message: 'Notifications marked as read',
      updated_count: 2,
    });
    assert.deepEqual(query.calls[0].params, [ELDER]);
    assert.match(query.calls[0].sql, /SET status = 'read'/);
    assert.match(query.calls[0].sql, /status = 'unread'/);

    const other = await patch(`${base}/read-all`, { elder_id: OTHER });
    assert.equal(other.status, 403);
    assert.equal(query.calls.length, 1);
  });
});

// A consent stub that records the permission asked for and lets the request through,
// so the caregiver scoping below can be checked without a database.
function passingConsent(log) {
  return (permission) => (_req, _res, next) => {
    log.push(permission);
    next();
  };
}

async function withScopedRouter(user, query, consentLog, fn) {
  const repo = createNotificationsRepository({ query });
  const service = createNotificationsService({ repo });
  const controller = createNotificationsController({
    service,
    consent: passingConsent(consentLog),
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/api/notifications',
    createNotificationsRouter({
      controller,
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
    await fn(`http://127.0.0.1:${server.address().port}/api/notifications`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('caregiver list: sees elder-wide rows plus rows addressed to them only', async () => {
  const query = recordingQuery([]);
  const consentLog = [];
  await withScopedRouter(
    { role: 'family', user_id: CAREGIVER },
    query,
    consentLog,
    async (base) => {
      const response = await fetch(`${base}?elder_id=${ELDER}`);
      assert.equal(response.status, 200);
      assert.deepEqual(consentLog, ['read_only']);
      assert.match(
        query.calls[0].sql,
        /user_id = \$1\s+AND \(caregiver_id IS NULL OR caregiver_id = \$2\)/
      );
      assert.deepEqual(query.calls[0].params, [ELDER, CAREGIVER]);

      query.calls.length = 0;
      await fetch(`${base}?elder_id=${ELDER}&category=sos`);
      assert.match(query.calls[0].sql, /\(caregiver_id IS NULL OR caregiver_id = \$2\)/);
      assert.match(query.calls[0].sql, /type = ANY\(\$3::varchar\[\]\)/);
      assert.deepEqual(query.calls[0].params, [ELDER, CAREGIVER, ['sos']]);
    }
  );
});

test('elder list is unchanged: no caregiver predicate, every row for the elder', async () => {
  const query = recordingQuery([]);
  await withRouter({ role: 'elder', user_id: ELDER }, query, async (base) => {
    await fetch(`${base}?elder_id=${ELDER}`);
    assert.doesNotMatch(query.calls[0].sql, /caregiver_id/);
    assert.deepEqual(query.calls[0].params, [ELDER]);
  });
});

test('caregiver read-all marks only rows addressed to that caregiver', async () => {
  const query = recordingQuery([{ notification_id: 'n1' }]);
  const consentLog = [];
  await withScopedRouter(
    { role: 'family', user_id: CAREGIVER },
    query,
    consentLog,
    async (base) => {
      const response = await patch(`${base}/read-all`, { elder_id: ELDER });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        message: 'Notifications marked as read',
        updated_count: 1,
      });
      assert.deepEqual(consentLog, ['read_only']);
      assert.match(
        query.calls[0].sql,
        /user_id = \$1\s+AND caregiver_id = \$2\s+AND status = 'unread'/
      );
      assert.deepEqual(query.calls[0].params, [ELDER, CAREGIVER]);
    }
  );
});

test('elder read-all marks only elder-wide rows, never rows addressed to caregivers', async () => {
  const query = recordingQuery([]);
  await withRouter({ role: 'elder', user_id: ELDER }, query, async (base) => {
    await patch(`${base}/read-all`, { elder_id: ELDER });
    assert.match(query.calls[0].sql, /caregiver_id IS NULL/);
    assert.deepEqual(query.calls[0].params, [ELDER]);
  });
});

test('an elder omitting elder_id reads and marks their own notifications', async () => {
  const query = recordingQuery([]);
  await withRouter({ role: 'elder', user_id: ELDER }, query, async (base) => {
    assert.equal((await fetch(base)).status, 200);
    assert.deepEqual(query.calls[0].params, [ELDER]);

    assert.equal((await patch(`${base}/read-all`, {})).status, 200);
    assert.deepEqual(query.calls[1].params, [ELDER]);
  });
});

test('a caregiver must still name the elder', async () => {
  const query = recordingQuery([]);
  await withScopedRouter({ role: 'family', user_id: CAREGIVER }, query, [], async (base) => {
    const list = await fetch(base);
    assert.equal(list.status, 400);
    assert.equal((await list.json()).error.code, 'INVALID_ELDER_ID');
    const readAll = await patch(`${base}/read-all`, {});
    assert.equal(readAll.status, 400);
  });
  assert.equal(query.calls.length, 0);
});

test('web caregivers are refused on read-all before consent or any query; GET stays open', async () => {
  const query = recordingQuery([]);
  const consentLog = [];
  await withScopedRouter(
    { role: 'family', user_id: CAREGIVER, client_type: 'web' },
    query,
    consentLog,
    async (base) => {
      const response = await patch(`${base}/read-all`, { elder_id: ELDER });
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, 'WEB_PORTAL_READ_ONLY');
      assert.deepEqual(consentLog, []);
      assert.equal(query.calls.length, 0);

      // Reading is allowed from the web portal (consent still applies).
      assert.equal((await fetch(`${base}?elder_id=${ELDER}`)).status, 200);
    }
  );
});

test('read-all chain: role, gate, then authorization; no idempotency (PATCH)', () => {
  const router = createNotificationsRouter({ service: {} });
  const names = router.stack
    .find((l) => l.route?.path === '/read-all')
    .route.stack.map((l) => l.name);
  assert.equal(names[1], 'requireMobileClientAuthorization');
  assert.equal(names[2], 'authorizeElder');
  assert.ok(!names.some((name) => /idempot/i.test(name)));
});
