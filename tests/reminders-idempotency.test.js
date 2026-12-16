// Idempotency on reminders is optional and comes only from the shared DEMO-2
// middleware. The local "header required" guard must not exist any more.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';

import { createRemindersRouter } from '../src/features/reminders/reminders-routes.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { errorHandler } from '../src/middleware/error-handler.js';

function memoryStore() {
  const data = new Map();
  return {
    async acquireLock(key, value) {
      if (data.has(key)) return false;
      data.set(key, value);
      return true;
    },
    async get(key) {
      return data.get(key) ?? null;
    },
    async set(key, value) {
      data.set(key, value);
    },
    async del(key) {
      data.delete(key);
    },
  };
}

test('log-dose and refill chains use the injected shared middleware and no local key guard', () => {
  const shared = function sharedIdempotency(_req, _res, next) {
    next();
  };
  const router = createRemindersRouter({
    authMiddleware: (_req, _res, next) => next(),
    idempotencyMiddleware: shared,
  });
  for (const [method, path] of [
    ['post', '/:reminderId/log-dose'],
    ['patch', '/:reminderId/refill'],
  ]) {
    const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
    const names = layer.route.stack.map((l) => l.name);
    assert.ok(names.includes('sharedIdempotency'), `${method} ${path} uses shared middleware`);
    assert.ok(!names.includes('requireIdempotencyKey'), `${method} ${path} has no required guard`);
  }
});

test('the IDEMPOTENCY_KEY_REQUIRED code no longer exists in the reminders feature', () => {
  const source = readFileSync(
    new URL('../src/features/reminders/reminders-routes.js', import.meta.url),
    'utf8'
  );
  assert.ok(!source.includes('IDEMPOTENCY_KEY_REQUIRED'));
});

test('shared middleware: no header passes through, same key replays, different body is rejected', async () => {
  let handled = 0;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { user_id: 'u1' };
    next();
  });
  app.post(
    '/:reminderId/log-dose',
    createIdempotencyMiddleware({ store: memoryStore() }),
    (_req, res) => {
      handled += 1;
      res.status(200).json({ handled });
    }
  );
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/r1/log-dose`;
    const send = (body, key) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
        body: JSON.stringify(body),
      });

    assert.equal((await send({ status: 'completed' })).status, 200);
    assert.equal((await send({ status: 'completed' })).status, 200);
    assert.equal(handled, 2, 'requests without a key are processed every time');

    const first = await send({ status: 'completed' }, 'k1');
    const replay = await send({ status: 'completed' }, 'k1');
    assert.equal(first.status, 200);
    assert.equal(replay.status, 200);
    assert.equal(handled, 3, 'the replay did not run the handler again');

    const conflict = await send({ status: 'pending' }, 'k1');
    assert.equal(conflict.status, 422);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
