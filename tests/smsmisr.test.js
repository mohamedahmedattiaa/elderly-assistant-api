import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseEnv } from '../src/config/env.js';
import { createSmsProvider, formatEgyptMobileForSmsMisr } from '../src/infra/sms.js';

describe('SMSMisr Egypt SMS & OTP provider', () => {
  it('formats Egyptian mobile numbers (including Arabic-Indic digits) without leading + for SMSMisr', () => {
    assert.equal(formatEgyptMobileForSmsMisr('+201001234567'), '201001234567');
    assert.equal(formatEgyptMobileForSmsMisr('01123456789'), '201123456789');
    assert.equal(formatEgyptMobileForSmsMisr('00201234567890'), '201234567890');
    assert.equal(formatEgyptMobileForSmsMisr('٠١٠٠١٢٣٤٥٦٧'), '201001234567');
  });

  it('validates credentials, non-empty text, and Egyptian mobile before calling fetch', async () => {
    const missingCreds = createSmsProvider('smsmisr', { SMSMISR_USERNAME: 'u' });
    await assert.rejects(
      () => missingCreds.send('+201001234567', 'Rafiq code: 123456'),
      /credentials/
    );

    let fetchCalled = false;
    const provider = createSmsProvider('smsmisr', {
      SMSMISR_USERNAME: 'rafiq_user',
      SMSMISR_PASSWORD: 'secret_password',
      SMSMISR_SENDER: 'Rafiq',
      fetchImpl: async () => {
        fetchCalled = true;
        return Response.json({ code: '1901' });
      },
    });

    await assert.rejects(() => provider.send('+201001234567', ''), /SMS text is required/);
    await assert.rejects(() => provider.send('', 'Rafiq code: 123456'), /Valid Egyptian mobile/);
    await assert.rejects(() => provider.send('+12025550123', 'Hello'), /Valid Egyptian mobile/);
    assert.equal(fetchCalled, false);
  });

  it('sends standard English and Arabic SMS via /api/SMS/ and rejects mismatched OTP code', async () => {
    const calls = [];
    const provider = createSmsProvider('smsmisr', {
      SMSMISR_USERNAME: 'rafiq_user',
      SMSMISR_PASSWORD: 'secret_password',
      SMSMISR_SENDER: 'Rafiq',
      SMSMISR_ENVIRONMENT: '2',
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return Response.json({ code: '1901', SMSID: 'sms-1' });
      },
    });

    await provider.send('٠١٠٠١٢٣٤٥٦٧', 'Rafiq verification code: 482910');
    assert.equal(calls[0].url, 'https://smsmisr.com/api/SMS/');
    assert.equal(calls[0].body.mobile, '201001234567');
    assert.equal(calls[0].body.language, '1');
    assert.equal(calls[0].body.environment, '2');

    await provider.send('+201001234567', 'رمز التحقق الخاص بك في رفيق: 482910');
    assert.equal(calls[1].body.language, '2');

    // Sending 4901 to /api/SMS/ fails strict per-endpoint code check (expects 1901)
    const wrongCodeSms = createSmsProvider('smsmisr', {
      SMSMISR_USERNAME: 'u',
      SMSMISR_PASSWORD: 'p',
      SMSMISR_SENDER: 's',
      fetchImpl: async () => Response.json({ code: '4901' }),
    });
    await assert.rejects(() => wrongCodeSms.send('+201001234567', 'Hi'), /code 4901/);
  });

  it('uses dedicated /api/OTP/ (expects 4901) and handles HTTP 500, invalid JSON & error codes', async () => {
    const calls = [];
    const otpProvider = createSmsProvider('smsmisr', {
      SMSMISR_USERNAME: 'rafiq_user',
      SMSMISR_PASSWORD: 'secret_password',
      SMSMISR_SENDER: 'Rafiq',
      SMSMISR_TEMPLATE: 'tpl-uuid-123',
      SMSMISR_ENVIRONMENT: '1',
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return Response.json({ code: '4901', SMSID: 'otp-1' });
      },
    });

    await otpProvider.send('+201555667788', 'Rafiq verification code: 654321');
    assert.equal(calls[0].url, 'https://smsmisr.com/api/OTP/');
    assert.deepEqual(calls[0].body, {
      environment: '1',
      username: 'rafiq_user',
      password: 'secret_password',
      sender: 'Rafiq',
      mobile: '201555667788',
      template: 'tpl-uuid-123',
      otp: '654321',
    });

    // Sending 1901 on /api/OTP/ fails strict per-endpoint code check (expects 4901)
    const wrongCodeOtp = createSmsProvider('smsmisr', {
      SMSMISR_USERNAME: 'u',
      SMSMISR_PASSWORD: 'p',
      SMSMISR_SENDER: 's',
      SMSMISR_TEMPLATE: 'tpl-1',
      fetchImpl: async () => Response.json({ code: '1901' }),
    });
    await assert.rejects(() => wrongCodeOtp.send('+201001234567', 'Code 123456'), /code 1901/);

    const httpErrorProvider = createSmsProvider('smsmisr', {
      SMSMISR_USERNAME: 'u',
      SMSMISR_PASSWORD: 'p',
      SMSMISR_SENDER: 's',
      fetchImpl: async () => new Response('upstream error', { status: 500 }),
    });
    await assert.rejects(
      () => httpErrorProvider.send('+201001234567', 'Rafiq code: 123456'),
      /failed \(500\)/
    );

    const badJsonProvider = createSmsProvider('smsmisr', {
      SMSMISR_USERNAME: 'u',
      SMSMISR_PASSWORD: 'p',
      SMSMISR_SENDER: 's',
      fetchImpl: async () => new Response('<html>bad</html>', { status: 200 }),
    });
    await assert.rejects(
      () => badJsonProvider.send('+201001234567', 'Rafiq code: 123456'),
      /invalid JSON/
    );
  });

  it('requires SMSMISR_* vars when SMS_PROVIDER=smsmisr in env.js', () => {
    assert.throws(
      () =>
        parseEnv({
          DATABASE_URL: 'postgresql://rafiq:pass@localhost:5432/rafiq_demo',
          REDIS_URL: 'redis://localhost:6379',
          JWT_SECRET: 'test-access-secret-123456',
          JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
          SMS_PROVIDER: 'smsmisr',
        }),
      /SMSMISR_USERNAME/
    );

    const env = parseEnv({
      DATABASE_URL: 'postgresql://rafiq:pass@localhost:5432/rafiq_demo',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-access-secret-123456',
      JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
      SMS_PROVIDER: 'smsmisr',
      SMSMISR_USERNAME: 'rafiq_user',
      SMSMISR_PASSWORD: 'secret_password',
      SMSMISR_SENDER: 'Rafiq',
      SMSMISR_ENVIRONMENT: '2',
    });

    assert.equal(env.SMS_PROVIDER, 'smsmisr');
    assert.equal(env.SMSMISR_ENVIRONMENT, '2');
  });
});
