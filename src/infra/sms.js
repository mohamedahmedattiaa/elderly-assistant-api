import { randomUUID } from 'node:crypto';
import { toWesternDigits } from '../middleware/normalize-phone.js';

const TWILIO_TIMEOUT_MS = 10_000;
const SMSMISR_TIMEOUT_MS = 10_000;
const SMSMISR_LIVE_BASE_URL = 'https://api.smsmisr.com/api/v2';
const SMSMISR_SANDBOX_BASE_URL = 'https://api.smsmisr.com/sandbox/api/v2';
const SMSMISR_EGYPT_E164_REGEX = /^\+201[0125]\d{8}$/;
const SMSMISR_SANDBOX_TEST_NUMBER = '+12025550123';

export function formatEgyptMobileForSmsMisr(phone) {
  const normalized = toWesternDigits(String(phone || '')).replace(/\D/g, '');
  if (!normalized) {
    return '';
  }
  if (normalized.startsWith('0020')) {
    return `+${normalized.slice(2)}`;
  }
  if (normalized.startsWith('20')) {
    return `+${normalized}`;
  }
  if (normalized.startsWith('01') && normalized.length === 11) {
    return `+2${normalized}`;
  }
  return `+${normalized}`;
}

const providerFactories = {
  dev: () => ({
    async send(phone, text) {
      if (!phone || !text) {
        throw new Error('SMS phone and text are required');
      }
      console.log(`[DEV SMS] ${phone}: ${text}`);
    },
  }),

  twilio: (config) => ({
    async send(phone, text) {
      const sid = config.TWILIO_ACCOUNT_SID;
      const token = config.TWILIO_AUTH_TOKEN;
      const from = config.TWILIO_FROM_NUMBER;

      if (!sid || !token || !from) {
        throw new Error('Twilio credentials are not configured');
      }

      const auth = Buffer.from(`${sid}:${token}`).toString('base64');
      const body = new URLSearchParams({ To: phone, From: from, Body: text });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: AbortSignal.timeout(TWILIO_TIMEOUT_MS),
      });

      if (!res.ok) {
        const detail = await res.text();
        throw new Error(`Twilio SMS failed (${res.status}): ${detail}`);
      }
    },
  }),

  smsmisr: (config) => ({
    async send(phone, text) {
      const clientId = config.SMSMISR_CLIENT_ID;
      const apiKey = config.SMSMISR_API_KEY;
      const sender = config.SMSMISR_SENDER;

      if (!clientId || !apiKey || !sender) {
        throw new Error('SMSMisr credentials are not configured');
      }

      if (!text || !String(text).trim()) {
        throw new Error('SMS text is required');
      }

      const environment = config.SMSMISR_ENVIRONMENT === 'live' ? 'live' : 'sandbox';
      const to = formatEgyptMobileForSmsMisr(phone);
      const isAllowedRecipient =
        SMSMISR_EGYPT_E164_REGEX.test(to) ||
        (environment === 'sandbox' && to === SMSMISR_SANDBOX_TEST_NUMBER);

      if (!isAllowedRecipient) {
        throw new Error('Valid Egyptian mobile number is required for SMSMisr');
      }

      const baseUrl = environment === 'live' ? SMSMISR_LIVE_BASE_URL : SMSMISR_SANDBOX_BASE_URL;
      const otpMatch = String(text).match(/(?:code|otp|رمز|كود)[^\d]{0,40}(\d{6})\b/i);
      const fetchFn = config.fetchImpl || fetch;

      let endpoint;
      let payload;

      if (otpMatch) {
        endpoint = `${baseUrl}/otp`;
        const isArabic = /[\u0600-\u06FF]/.test(String(text));
        const templateCode = config.SMSMISR_TEMPLATE_CODE || (isArabic ? 'sys-ar' : 'sys-en');
        payload = {
          sender,
          to,
          templateCode,
          code: otpMatch[1],
        };
      } else {
        endpoint = `${baseUrl}/messages`;
        payload = {
          sender,
          to,
          text: String(text),
        };
      }

      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'X-Client-Id': clientId,
          Authorization: `Bearer ${apiKey}`,
          'Idempotency-Key': randomUUID(),
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(SMSMISR_TIMEOUT_MS),
      });

      const raw = await res.text();
      if (!res.ok) {
        throw new Error(`SMSMisr request failed (${res.status}): ${raw}`);
      }

      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error(`SMSMisr returned invalid JSON: ${raw}`);
      }

      if (data?.success === false || data?.status === 'failed') {
        throw new Error(`SMSMisr delivery failed: ${raw}`);
      }
    },
  }),
};

export function createSmsProvider(
  providerName = process.env.SMS_PROVIDER || 'dev',
  config = process.env
) {
  const factory = providerFactories[providerName];
  if (!factory) {
    throw new Error(`Unsupported SMS provider: ${providerName}`);
  }
  return factory(config);
}

export const sms = createSmsProvider();
