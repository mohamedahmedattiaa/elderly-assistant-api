import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseEnv } from '../src/config/env.js';
import { createSmsProvider, formatEgyptMobileForSmsMisr } from '../src/infra/sms.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('SMSMisr Egypt SMS & OTP provider (API v2)', () => {
  it('formats Egyptian mobile numbers (including Arabic-Indic digits) into E.164', () => {
    assert.equal(formatEgyptMobileForSmsMisr('+201001234567'), '+201001234567');
    assert.equal(formatEgyptMobileForSmsMisr('01123456789'), '+201123456789');
    assert.equal(formatEgyptMobileForSmsMisr('00201234567890'), '+201234567890');
    assert.equal(formatEgyptMobileForSmsMisr('٠١٠٠١٢٣٤٥٦٧'), '+201001234567');
    assert.equal(formatEgyptMobileForSmsMisr('+12025550123'), '+12025550123');
    assert.equal(formatEgyptMobileForSmsMisr(''), '');
  });

  it('validates credentials, text, Egyptian mobile, and sandbox test number before calling fetch', async () => {
    const missingCreds = createSmsProvider('smsmisr', { SMSMISR_CLIENT_ID: 'test-client-id' });
    await assert.rejects(
      () => missingCreds.send('+201001234567', 'Rafiq code: 123456'),
      /credentials/
    );

    let fetchCalled = false;
    const liveProvider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'test-client-id',
      SMSMISR_API_KEY: 'live-secret-key',
      SMSMISR_SENDER: 'Rafiq',
      SMSMISR_ENVIRONMENT: 'live',
      fetchImpl: async () => {
        fetchCalled = true;
        return Response.json({ id: 'msg-1', status: 'queued' });
      },
    });

    await assert.rejects(() => liveProvider.send('+201001234567', '  '), /SMS text is required/);
    await assert.rejects(
      () => liveProvider.send('', 'Rafiq code: 123456'),
      /Valid Egyptian mobile/
    );
    await assert.rejects(
      () => liveProvider.send('+12025550123', 'Rafiq code: 123456'),
      /Valid Egyptian mobile/
    );
    assert.equal(fetchCalled, false);

    // Sandbox permits +12025550123 test number
    const sandboxProvider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'sandbox',
      SMSMISR_API_KEY: 'sandbox-key',
      SMSMISR_SENDER: 'OTP Sender',
      SMSMISR_ENVIRONMENT: 'sandbox',
      fetchImpl: async () => {
        fetchCalled = true;
        return Response.json({ id: 'sb-1', status: 'queued' });
      },
    });
    await sandboxProvider.send('+12025550123', 'Rafiq verification code: 123456');
    assert.equal(fetchCalled, true);
  });

  it('sends OTP via POST /v2/otp with auth headers, auto sys-ar/sys-en, and custom templateCode', async () => {
    const calls = [];
    const provider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'test-client-id',
      SMSMISR_API_KEY: 'secret-api-key',
      SMSMISR_SENDER: 'Rafiq',
      SMSMISR_ENVIRONMENT: 'live',
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return Response.json({ id: 'otp-1', status: 'queued' });
      },
    });

    await provider.send('٠١٠٠١٢٣٤٥٦٧', 'Rafiq verification code: 482910');
    assert.equal(calls[0].url, 'https://api.smsmisr.com/api/v2/otp');
    assert.equal(calls[0].headers['X-Client-Id'], 'test-client-id');
    assert.equal(calls[0].headers.Authorization, 'Bearer secret-api-key');
    assert.match(calls[0].headers['Idempotency-Key'], UUID_REGEX);
    assert.equal(calls[0].headers.Accept, 'application/json');
    assert.equal(calls[0].headers['Content-Type'], 'application/json');
    assert.deepEqual(calls[0].body, {
      sender: 'Rafiq',
      to: '+201001234567',
      templateCode: 'sys-en',
      code: '482910',
    });

    await provider.send('+201112223344', 'رمز التحقق الخاص بك في رفيق: 654321');
    assert.equal(calls[1].body.templateCode, 'sys-ar');
    assert.equal(calls[1].body.code, '654321');

    const customTplProvider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'test-client-id',
      SMSMISR_API_KEY: 'secret-api-key',
      SMSMISR_SENDER: 'Rafiq',
      SMSMISR_TEMPLATE_CODE: 'custom-tpl-01',
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return Response.json({ id: 'otp-2', status: 'queued' });
      },
    });

    await customTplProvider.send('01234567890', 'Rafiq code: 998877');
    assert.equal(calls[2].url, 'https://api.smsmisr.com/sandbox/api/v2/otp');
    assert.equal(calls[2].body.templateCode, 'custom-tpl-01');
    assert.equal(calls[2].body.to, '+201234567890');
  });

  it('sends standard SMS via POST /v2/messages and handles HTTP 500 & invalid JSON', async () => {
    const calls = [];
    const smsProvider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'test-client-id',
      SMSMISR_API_KEY: 'secret-api-key',
      SMSMISR_SENDER: 'Rafiq',
      SMSMISR_ENVIRONMENT: 'live',
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return Response.json({ id: 'msg-1', status: 'queued' });
      },
    });

    await smsProvider.send('+201555667788', 'SOS alert from Fatima at home');
    assert.equal(calls[0].url, 'https://api.smsmisr.com/api/v2/messages');
    assert.deepEqual(calls[0].body, {
      sender: 'Rafiq',
      to: '+201555667788',
      text: 'SOS alert from Fatima at home',
    });

    // Non-OTP message containing a 6-digit number should stay on /messages
    await smsProvider.send('+201555667788', 'SOS alert from Fatima, building 123456');
    assert.equal(calls[1].url, 'https://api.smsmisr.com/api/v2/messages');
    assert.equal(calls[1].body.text, 'SOS alert from Fatima, building 123456');

    const failSuccessProvider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'c',
      SMSMISR_API_KEY: 'k',
      SMSMISR_SENDER: 's',
      fetchImpl: async () => Response.json({ success: false, error: 'insufficient credit' }),
    });
    await assert.rejects(
      () => failSuccessProvider.send('+201001234567', 'Rafiq code: 123456'),
      /delivery failed/
    );

    const failStatusProvider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'c',
      SMSMISR_API_KEY: 'k',
      SMSMISR_SENDER: 's',
      fetchImpl: async () => Response.json({ id: 'msg-2', status: 'failed' }),
    });
    await assert.rejects(
      () => failStatusProvider.send('+201001234567', 'Rafiq code: 123456'),
      /delivery failed/
    );

    const httpErrorProvider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'c',
      SMSMISR_API_KEY: 'k',
      SMSMISR_SENDER: 's',
      fetchImpl: async () => new Response('upstream error', { status: 500 }),
    });
    await assert.rejects(
      () => httpErrorProvider.send('+201001234567', 'Rafiq code: 123456'),
      /failed \(500\)/
    );

    const badJsonProvider = createSmsProvider('smsmisr', {
      SMSMISR_CLIENT_ID: 'c',
      SMSMISR_API_KEY: 'k',
      SMSMISR_SENDER: 's',
      fetchImpl: async () => new Response('<html>bad</html>', { status: 200 }),
    });
    await assert.rejects(
      () => badJsonProvider.send('+201001234567', 'Rafiq code: 123456'),
      /invalid JSON/
    );
  });

  it('requires SMSMISR_CLIENT_ID, SMSMISR_API_KEY, and SMSMISR_SENDER when SMS_PROVIDER=smsmisr', () => {
    assert.throws(
      () =>
        parseEnv({
          DATABASE_URL: 'postgresql://rafiq:pass@localhost:5432/rafiq_demo',
          REDIS_URL: 'redis://localhost:6379',
          JWT_SECRET: 'test-access-secret-123456',
          JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
          SMS_PROVIDER: 'smsmisr',
        }),
      /SMSMISR_CLIENT_ID/
    );

    const env = parseEnv({
      DATABASE_URL: 'postgresql://rafiq:pass@localhost:5432/rafiq_demo',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-access-secret-123456',
      JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
      SMS_PROVIDER: 'smsmisr',
      SMSMISR_CLIENT_ID: 'test-client-id',
      SMSMISR_API_KEY: 'secret-api-key',
      SMSMISR_SENDER: 'Rafiq',
      SMSMISR_TEMPLATE_CODE: 'sys-ar',
      SMSMISR_ENVIRONMENT: 'sandbox',
    });

    assert.equal(env.SMS_PROVIDER, 'smsmisr');
    assert.equal(env.SMSMISR_CLIENT_ID, 'test-client-id');
    assert.equal(env.SMSMISR_TEMPLATE_CODE, 'sys-ar');
    assert.equal(env.SMSMISR_ENVIRONMENT, 'sandbox');
  });
});
