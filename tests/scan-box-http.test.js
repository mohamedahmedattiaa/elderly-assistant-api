// Drives the scan service through the real global fetch against a local fake
// AI service (a real HTTP server on loopback). This proves the wire behaviour
// (path, X-Service-Key header, multipart body, real timeout and connection
// failures). It is NOT the real AI service: that is not configured here.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createScanService } from '../src/features/reminders/reminders-scan.js';

const IMAGE = { buffer: Buffer.from('fake-jpeg-bytes'), mimetype: 'image/jpeg' };

async function withFakeAi(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks),
    };
    requests.push(record);
    handler(record, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn({ url: `http://127.0.0.1:${server.address().port}`, requests });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('real HTTP round trip: path, service key, multipart image and field filtering', async () => {
  await withFakeAi(
    (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          detected: true,
          name_ar: 'باراسيتامول',
          name_en: 'Paracetamol',
          strength: '500 mg',
          form: 'tablet',
          pills_per_box: 20,
          confidence: 0.93,
          internal_debug: 'must not leak',
        })
      );
    },
    async ({ url, requests }) => {
      const service = createScanService({ config: () => ({ url: `${url}/`, key: 'k-123' }) });
      const result = await service.scanMedicationBox(IMAGE);

      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].url, '/ai/scan-medication');
      assert.equal(requests[0].headers['x-service-key'], 'k-123');
      assert.match(requests[0].headers['content-type'], /^multipart\/form-data/);
      assert.ok(requests[0].body.includes(IMAGE.buffer), 'image bytes were forwarded');

      assert.deepEqual(Object.keys(result).sort(), [
        'confidence',
        'detected',
        'form',
        'name_ar',
        'name_en',
        'pills_per_box',
        'strength',
      ]);
      assert.equal(result.name_en, 'Paracetamol');
    }
  );
});

test('real HTTP: an upstream 500 becomes 502 AI_SERVICE_ERROR', async () => {
  await withFakeAi(
    (_req, res) => {
      res.statusCode = 500;
      res.end('boom');
    },
    async ({ url }) => {
      const service = createScanService({ config: () => ({ url, key: 'k' }) });
      await assert.rejects(service.scanMedicationBox(IMAGE), (error) =>
        Boolean(error.status === 502 && error.code === 'AI_SERVICE_ERROR')
      );
    }
  );
});

test('real HTTP: a server that never answers hits the timeout as 504 AI_SERVICE_TIMEOUT', async () => {
  await withFakeAi(
    () => {
      // Never respond.
    },
    async ({ url }) => {
      const service = createScanService({ config: () => ({ url, key: 'k' }), timeoutMs: 150 });
      const started = Date.now();
      await assert.rejects(service.scanMedicationBox(IMAGE), (error) =>
        Boolean(error.status === 504 && error.code === 'AI_SERVICE_TIMEOUT')
      );
      assert.ok(Date.now() - started < 3000);
    }
  );
});

test('real HTTP: a refused connection becomes 502, and a missing config stays 503', async () => {
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));

  const refused = createScanService({
    config: () => ({ url: `http://127.0.0.1:${port}`, key: 'k' }),
  });
  await assert.rejects(refused.scanMedicationBox(IMAGE), (error) =>
    Boolean(error.status === 502 && error.code === 'AI_SERVICE_ERROR')
  );

  const unset = createScanService({ config: () => ({ url: undefined, key: undefined }) });
  await assert.rejects(unset.scanMedicationBox(IMAGE), (error) =>
    Boolean(error.status === 503 && error.code === 'AI_SERVICE_NOT_CONFIGURED')
  );
});
