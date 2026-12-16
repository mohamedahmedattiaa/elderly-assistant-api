import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createScanService } from '../src/features/reminders/reminders-scan.js';
import { createRemindersController } from '../src/features/reminders/reminders-controller.js';
import { createRemindersRouter } from '../src/features/reminders/reminders-routes.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { parseEnv } from '../src/config/env.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const CAREGIVER = '20000000-0000-4000-8000-000000000001';
const FILE = { buffer: Buffer.from([1, 2, 3, 4]), mimetype: 'image/jpeg', size: 4 };
const CONFIG = () => ({ url: 'http://ai.internal:8000/', key: 'secret-key' });

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const DETECTED = {
  detected: true,
  name_ar: 'جلوكوفاج',
  name_en: 'Glucophage',
  strength: '500 mg',
  form: 'tablet',
  pills_per_box: 30,
  confidence: 'high',
};

test('scan service posts the image to /ai/scan-medication with the service key', async () => {
  let seen;
  const service = createScanService({
    config: CONFIG,
    fetchImpl: async (url, options) => {
      seen = { url, options };
      return jsonResponse({ ...DETECTED, internal_debug: 'x' });
    },
  });

  const result = await service.scanMedicationBox(FILE);

  assert.equal(seen.url, 'http://ai.internal:8000/ai/scan-medication');
  assert.equal(seen.options.method, 'POST');
  assert.equal(seen.options.headers['X-Service-Key'], 'secret-key');
  assert.ok(seen.options.body instanceof FormData);
  const sent = seen.options.body.get('image');
  assert.equal(sent.size, FILE.buffer.length);
  assert.ok(seen.options.signal, 'a timeout signal is attached');
  // Only the contracted fields are returned.
  assert.deepEqual(result, DETECTED);
});

test('scan service passes through detected:false', async () => {
  const service = createScanService({
    config: CONFIG,
    fetchImpl: async () => jsonResponse({ detected: false }),
  });
  assert.deepEqual(await service.scanMedicationBox(FILE), { detected: false });
});

test('scan service: missing url or key is 503 AI_SERVICE_NOT_CONFIGURED and never calls out', async () => {
  let called = false;
  for (const config of [() => ({}), () => ({ url: 'http://x' }), () => ({ key: 'k' })]) {
    const service = createScanService({
      config,
      fetchImpl: async () => {
        called = true;
      },
    });
    await assert.rejects(
      service.scanMedicationBox(FILE),
      (error) => error.status === 503 && error.code === 'AI_SERVICE_NOT_CONFIGURED'
    );
  }
  assert.equal(called, false);
});

test('scan service: a timeout is 504 AI_SERVICE_TIMEOUT', async () => {
  const service = createScanService({
    config: CONFIG,
    timeoutMs: 20,
    fetchImpl: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  });
  await assert.rejects(
    service.scanMedicationBox(FILE),
    (error) => error.status === 504 && error.code === 'AI_SERVICE_TIMEOUT'
  );
});

test('scan service: upstream failures are 502 AI_SERVICE_ERROR', async () => {
  const cases = [
    async () => jsonResponse({ detail: 'boom' }, 500),
    async () => jsonResponse({ detail: 'bad key' }, 401),
    async () => new Response('not json', { status: 200 }),
    async () => jsonResponse({ unexpected: true }),
    async () => {
      throw new TypeError('fetch failed');
    },
  ];
  for (const fetchImpl of cases) {
    const service = createScanService({ config: CONFIG, fetchImpl });
    await assert.rejects(
      service.scanMedicationBox(FILE),
      (error) => error.status === 502 && error.code === 'AI_SERVICE_ERROR'
    );
  }
});

function runScanBox(controller, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        resolve({ status: this.statusCode, body });
      },
    };
    controller.scanBox(req, res, (error) => resolve({ error }));
  });
}

test('scan-box handler: no image is 400 IMAGE_REQUIRED and the AI service is not called', async () => {
  let called = 0;
  const controller = createRemindersController({
    service: {},
    scanService: {
      scanMedicationBox: async () => {
        called += 1;
        return DETECTED;
      },
    },
  });
  const { error } = await runScanBox(controller, {});
  assert.equal(error.status, 400);
  assert.equal(error.code, 'IMAGE_REQUIRED');
  assert.equal(called, 0);
});

test('scan-box handler: returns 200 with the scan result, or forwards the service error', async () => {
  const ok = createRemindersController({
    service: {},
    scanService: { scanMedicationBox: async (file) => ({ detected: true, size: file.size }) },
  });
  const done = await runScanBox(ok, { file: FILE });
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { detected: true, size: 4 });

  const failing = createRemindersController({
    service: {},
    scanService: {
      scanMedicationBox: async () => {
        throw new Error('upstream');
      },
    },
  });
  const failed = await runScanBox(failing, { file: FILE });
  assert.equal(failed.error.message, 'upstream');
});

test('scan-box route: an unsupported image type is rejected before the AI service is called', async () => {
  let called = 0;
  const app = express();
  app.use(
    '/api/reminders',
    createRemindersRouter({
      scanService: {
        scanMedicationBox: async () => {
          called += 1;
          return DETECTED;
        },
      },
      authMiddleware: (req, _res, next) => {
        req.user = { role: 'family', user_id: CAREGIVER };
        next();
      },
    })
  );
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const form = new FormData();
    form.set('elder_id', ELDER);
    form.set('image', new Blob([new Uint8Array(10)], { type: 'application/pdf' }), 'x.pdf');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/reminders/scan-box`,
      {
        method: 'POST',
        body: form,
      }
    );
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_IMAGE_TYPE');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(called, 0);
});

test('the scan service never writes the image anywhere (buffer is only forwarded)', async () => {
  const source = (await import('node:fs')).readFileSync(
    new URL('../src/features/reminders/reminders-scan.js', import.meta.url),
    'utf8'
  );
  assert.ok(!/from 'node:fs'|writeFile|createWriteStream|diskStorage/.test(source));
});

test('env: AI service settings are optional and blank means unconfigured', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@localhost/db',
    REDIS_URL: 'redis://localhost:6379',
    JWT_SECRET: 'x'.repeat(16),
    JWT_REFRESH_SECRET: 'y'.repeat(16),
  };
  assert.equal(parseEnv(base).AI_SERVICE_URL, undefined);
  assert.equal(
    parseEnv({ ...base, AI_SERVICE_URL: '', AI_SERVICE_KEY: '' }).AI_SERVICE_URL,
    undefined
  );
  assert.equal(
    parseEnv({ ...base, AI_SERVICE_URL: 'http://ai:8000', AI_SERVICE_KEY: 'k' }).AI_SERVICE_KEY,
    'k'
  );
  assert.throws(() => parseEnv({ ...base, AI_SERVICE_URL: 'not a url' }));
});
