import crypto from 'node:crypto';
import { connectRedis, keys, redis } from './redis.js';
import { AppError } from '../middleware/error-handler.js';

const OTP_TTL_SECONDS = 300;
const OTP_RATE_WINDOW_SECONDS = 600;
const OTP_MAX_REQUESTS = 3;
const OTP_COOLDOWN_SECONDS = 45;
const OTP_MAX_VERIFY_ATTEMPTS = 5;
const RESET_TOKEN_TTL_SECONDS = 600;

export function createRedisOtpStore(
  client = redis,
  { maxAttempts = OTP_MAX_VERIFY_ATTEMPTS } = {}
) {
  function otpKey(phone, purpose) {
    return purpose === 'password_reset' ? keys.otpReset(phone) : keys.otp(phone);
  }

  return {
    async assertRateLimit(phone) {
      await connectRedis(client);
      const cooldownKey = keys.otpCooldown(phone);
      const inCooldown = await client.get(cooldownKey);
      if (inCooldown) {
        throw new AppError(
          429,
          'OTP_COOLDOWN',
          'يرجى الانتظار قليلاً قبل طلب رمز تحقق جديد',
          'Please wait 45 seconds before requesting another verification code'
        );
      }

      const rateKey = keys.otpRate(phone);
      const count = Number((await client.get(rateKey)) || 0);
      if (count >= OTP_MAX_REQUESTS) {
        throw new AppError(
          429,
          'OTP_RATE_LIMITED',
          'تم تجاوز الحد الأقصى لطلبات رمز التحقق، حاول بعد 10 دقائق',
          'Too many OTP requests; please try again in 10 minutes'
        );
      }
    },

    async create(phone, purpose = 'register') {
      await connectRedis(client);
      const code = String(crypto.randomInt(100000, 1000000));
      const key = otpKey(phone, purpose);
      const rateKey = keys.otpRate(phone);
      const cooldownKey = keys.otpCooldown(phone);
      const attemptsKey = keys.otpAttempts(phone, purpose);

      await client.set(key, code, 'EX', OTP_TTL_SECONDS);
      await client.del(attemptsKey);
      await client.set(cooldownKey, '1', 'EX', OTP_COOLDOWN_SECONDS);

      const newCount = await client.incr(rateKey);
      if (newCount === 1) {
        await client.expire(rateKey, OTP_RATE_WINDOW_SECONDS);
      }

      return code;
    },

    async verify(phone, code, purpose = 'register') {
      await connectRedis(client);
      const key = otpKey(phone, purpose);
      const attemptsKey = keys.otpAttempts(phone, purpose);
      const stored = await client.get(key);
      if (!stored) {
        return false;
      }

      if (stored !== code) {
        const attempts = await client.incr(attemptsKey);
        if (attempts === 1) {
          await client.expire(attemptsKey, OTP_TTL_SECONDS);
        }
        if (attempts >= maxAttempts) {
          await client.del(key, attemptsKey);
        }
        return false;
      }

      const consumed = await client.getdel(key);
      await client.del(attemptsKey);
      return consumed === code;
    },

    async createResetToken(phone) {
      await connectRedis(client);
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      await client.set(keys.resetToken(tokenHash), phone, 'EX', RESET_TOKEN_TTL_SECONDS);
      return rawToken;
    },

    async consumeResetToken(phone, rawToken) {
      await connectRedis(client);
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const key = keys.resetToken(tokenHash);
      const storedPhone = await client.get(key);
      if (!storedPhone || storedPhone !== phone) {
        return false;
      }
      const consumed = await client.getdel(key);
      return consumed === phone;
    },
  };
}
