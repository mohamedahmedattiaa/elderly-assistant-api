import test from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/app.js';

// Normalization runs before authentication, so unauthenticated requests are
// enough to tell whether it was applied: 400 INVALID_PHONE means it ran,
// 401 means the request reached the router's auth check.
test('hospital landlines bypass mobile normalization, while companion/doctor/user phones still validate', async () => {
  const server = createApp().listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (path, body) => {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };

    const landline = await post('/api/hospitals', { phone: '02 2345 6789' });
    assert.equal(landline.status, 401);

    for (const [path, body] of [
      ['/api/appointments', { companion_phone: '02 2345 6789' }],
      ['/api/reminders', { phone: '02 2345 6789' }],
      ['/api/auth/login', { phone: '02 2345 6789' }],
    ]) {
      const result = await post(path, body);
      assert.equal(result.status, 400, path);
      assert.equal(result.body.error.code, 'INVALID_PHONE', path);
    }

    // The exemption is exact: a look-alike path is still normalized.
    const lookalike = await post('/api/hospitals-extra', { phone: 'abc' });
    assert.equal(lookalike.body.error.code, 'INVALID_PHONE');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
