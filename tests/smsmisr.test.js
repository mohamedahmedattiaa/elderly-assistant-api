import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseEnv } from '../src/config/env.js';
import { createSmsProvider, formatEgyptMobileForSmsMisr } from '../src/infra/sms.js';

describe('SMSMisr Egypt SMS & OTP provider', () => {
  it('formats Egyptian mobile numbers without leading + for SMSMisr', () => {
    assert.equal(formatEgyptMobileForSmsMisr('+201001234567'), '201001234567');
    assert.equal(formatEgyptMobileForSmsMisr('01123456789'), '201123456789');
    assert.equal(formatEgyptMobileForSmsMisr('00201234567890'), '201234567890');
  });

  it('throws when SMSMisr credentials are missing', async () => {
    const provider = createSmsProvider('smsmisr', { SMSMISR_USERNAME: 'u' });
    await assert.rejects(() => provider.send('+201001234567', 'Rafiq code: 123456'), /credentials/);
  });

  it('sends standard English and Arabic SMS via /api/SMS/ when no OTP template is set', async () => {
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

    await provider.send('+201001234567', 'Rafiq verification code: 482910');
    assert.equal(calls[0].url, 'https://smsmisr.com/api/SMS/');
    assert.equal(calls[0].body.mobile, '201001234567');
    assert.equal(calls[0].body.language, '1');
    assert.equal(calls[0].body.environment, '2');

    await provider.send('+201001234567', 'رمز التحقق الخاص بك في رفيق: 482910');
    assert.equal(calls[1].body.language, '2');
  });

  it('uses dedicated /api/OTP/ endpoint when SMSMISR_TEMPLATE is configured and throws on error code', async () => {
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

    const failingProvider = createSmsProvider('smsmisr', {
      SMSMISR_USERNAME: 'rafiq_user',
      SMSMISR_PASSWORD: 'secret_password',
      SMSMISR_SENDER: 'Rafiq',
      fetchImpl: async () => Response.json({ code: '1903', message: 'Invalid credentials' }),
    });
    await assert.rejects(
      () => failingProvider.send('+201001234567', 'Rafiq code: 123456'),
      /code 1903/
    );
  });

  it('validates SMS_PROVIDER=smsmisr and SMSMISR_* vars in env.js', () => {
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
