import { z } from 'zod';

// A blank value in .env ("AI_SERVICE_URL=") means "not configured".
const emptyToUndefined = (value) => (value === '' ? undefined : value);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    HOST: z.string().min(1).default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: z
      .string()
      .min(1)
      .refine((val) => val.startsWith('postgres://') || val.startsWith('postgresql://'), {
        message: 'DATABASE_URL must start with postgres:// or postgresql://',
      }),
    REDIS_URL: z
      .string()
      .min(1)
      .refine((val) => val.startsWith('redis://') || val.startsWith('rediss://'), {
        message: 'REDIS_URL must start with redis:// or rediss://',
      }),
    JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
    JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET must be at least 16 characters'),
    JWT_ACCESS_EXPIRES_IN: z.string().min(1).default('15m'),
    JWT_REFRESH_EXPIRES_IN: z.string().min(1).default('30d'),
    SMS_PROVIDER: z.enum(['dev', 'twilio', 'smsmisr']).default('dev'),
    DEMO_RETURN_OTP: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    SMSMISR_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    SMSMISR_API_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    SMSMISR_SENDER: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    SMSMISR_TEMPLATE_CODE: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    SMSMISR_ENVIRONMENT: z.preprocess(emptyToUndefined, z.enum(['live', 'sandbox']).optional()),
    SOS_ESCALATION_DELAY_MS: z.coerce.number().int().min(100).max(120000).default(12000),
    // Optional: medication box scanning (POST /api/reminders/scan-box). Without
    // AI_SERVICE_URL or SERVICE_KEY the endpoint answers 503 AI_SERVICE_NOT_CONFIGURED.
    AI_SERVICE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
    // The shared Node <-> FastAPI key, sent as the X-Service-Key header.
    SERVICE_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    SOS_INLINE_WORKER: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  })
  .superRefine((data, ctx) => {
    if (data.SMS_PROVIDER === 'smsmisr') {
      for (const key of ['SMSMISR_CLIENT_ID', 'SMSMISR_API_KEY', 'SMSMISR_SENDER']) {
        if (!data[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when SMS_PROVIDER=smsmisr`,
          });
        }
      }
    }
  });

export function parseEnv(source = process.env) {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return result.data;
}
