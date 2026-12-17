import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { validate } from '../src/utils/validate.js';
import {
  listRemindersQuerySchema,
  createReminderSchema,
  updateReminderSchema,
  doseStatusSchema,
  refillSchema,
} from '../src/features/reminders/reminders-schemas.js';
import { createRemindersRouter } from '../src/features/reminders/reminders-routes.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const ELDER = '10000000-0000-4000-8000-000000000001';

test('reminder schemas accept valid payloads and apply defaults', () => {
  assert.equal(
    validate(createReminderSchema, {
      elder_id: ELDER,
      type: 'med',
      title: '  Aspirin ',
      scheduled_time: '08:30',
    }).repeat_pattern,
    'daily'
  );
  assert.equal(validate(doseStatusSchema, {}).status, 'completed');
  assert.equal(validate(refillSchema, { remaining_pills: 0 }).remaining_pills, 0);
  assert.deepEqual(validate(updateReminderSchema, { dosage: null }), {
    dosage: null,
  });
});

test('reminder schemas reject invalid UUIDs, dates, times and counts with 400', () => {
  const bad = [
    [listRemindersQuerySchema, { elder_id: 'nope' }],
    [listRemindersQuerySchema, { elder_id: ELDER, date: '2026-02-31' }],
    [createReminderSchema, { elder_id: ELDER, type: 'med', title: 'x', scheduled_time: '25:00' }],
    [createReminderSchema, { elder_id: ELDER, type: 'other', title: 'x', scheduled_time: '08:00' }],
    [
      createReminderSchema,
      { elder_id: ELDER, type: 'med', title: 'x', scheduled_time: '08:00', remaining_pills: -1 },
    ],
    [updateReminderSchema, {}],
    [doseStatusSchema, { status: 'bogus' }],
    [refillSchema, { remaining_pills: 1.5 }],
    [refillSchema, {}],
  ];

  for (const [schema, payload] of bad) {
    assert.throws(
      () => validate(schema, payload),
      (error) => error.status === 400 && error.code === 'VALIDATION_ERROR',
      JSON.stringify(payload)
    );
  }
});

async function withScanServer(fn) {
  const app = express();
  app.use(
    '/api/reminders',
    createRemindersRouter({
      authMiddleware: (req, _res, next) => {
        req.user = { role: 'family', user_id: ELDER };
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

function imageForm(bytes, type) {
  const form = new FormData();
  form.set('elder_id', ELDER);
  form.set('image', new Blob([new Uint8Array(bytes)], { type }), 'box.jpg');
  return form;
}

test('scan-box returns bilingual 400 for oversize (>4 MB) and unsupported uploads', async () => {
  await withScanServer(async (base) => {
    const tooBig = await fetch(`${base}/api/reminders/scan-box`, {
      method: 'POST',
      body: imageForm(4 * 1024 * 1024 + 1024, 'image/jpeg'),
    });
    assert.equal(tooBig.status, 400);
    const bigBody = await tooBig.json();
    assert.equal(bigBody.error.code, 'IMAGE_TOO_LARGE');
    assert.ok(bigBody.error.message_ar && bigBody.error.message_en);

    const wrongType = await fetch(`${base}/api/reminders/scan-box`, {
      method: 'POST',
      body: imageForm(1024, 'application/pdf'),
    });
    assert.equal(wrongType.status, 400);
    assert.equal((await wrongType.json()).error.code, 'INVALID_IMAGE_TYPE');
  });
});
