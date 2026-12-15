const TWILIO_TIMEOUT_MS = 10_000;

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
