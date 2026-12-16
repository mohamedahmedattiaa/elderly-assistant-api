// Starts the real app on an ephemeral port with a known JWT secret.
import { createApp } from '../../src/app.js';
import { TEST_ACCESS_SECRET, signAccessFixture } from './fixture-tokens.js';

export async function withApp(fn, appOptions = {}) {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = TEST_ACCESS_SECRET;
  const server = createApp(appOptions).listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, { token, fixture, body, headers = {} } = {}) => {
      const requestHeaders = { 'Content-Type': 'application/json', ...headers };
      const bearer = token ?? (fixture ? signAccessFixture(fixture) : undefined);
      if (bearer) requestHeaders.Authorization = `Bearer ${bearer}`;
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      return { status: response.status, payload };
    };
    await fn(call);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
}
