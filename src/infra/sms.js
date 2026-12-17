const TWILIO_TIMEOUT_MS = 10_000;
const SMSMISR_TIMEOUT_MS = 10_000;
const SMSMISR_SMS_URL = 'https://smsmisr.com/api/SMS/';
const SMSMISR_OTP_URL = 'https://smsmisr.com/api/OTP/';
const SMSMISR_SUCCESS_CODES = new Set(['1901', '4901']);

export function formatEgyptMobileForSmsMisr(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('0020')) {
    return digits.slice(2);
  }
  if (digits.startsWith('20')) {
    return digits;
  }
  if (digits.startsWith('01') && digits.length === 11) {
    return `2${digits}`;
  }
  return digits;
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
      const username = config.SMSMISR_USERNAME;
      const password = config.SMSMISR_PASSWORD;
      const sender = config.SMSMISR_SENDER;

      if (!username || !password || !sender) {
        throw new Error('SMSMisr credentials are not configured');
      }

      const mobile = formatEgyptMobileForSmsMisr(phone);
      const environment = String(config.SMSMISR_ENVIRONMENT || '2');
      const template = config.SMSMISR_TEMPLATE;
      const otpMatch = String(text || '').match(/\b(\d{6})\b/);
      const fetchFn = config.fetchImpl || fetch;

      let endpoint = SMSMISR_SMS_URL;
      let payload;

      if (template && otpMatch) {
        endpoint = SMSMISR_OTP_URL;
        payload = {
          environment,
          username,
          password,
          sender,
          mobile,
          template,
          otp: otpMatch[1],
        };
      } else {
        const isArabic = /[\u0600-\u06FF]/.test(String(text || ''));
        payload = {
          environment,
          username,
          password,
          sender,
          mobile,
          language: isArabic ? '2' : '1',
          message: String(text || ''),
        };
      }

      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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

      const code = String(data?.code ?? '');
      if (!SMSMISR_SUCCESS_CODES.has(code)) {
        throw new Error(`SMSMisr delivery failed (code ${code || 'unknown'}): ${raw}`);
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
