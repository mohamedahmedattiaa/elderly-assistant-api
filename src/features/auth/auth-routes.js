import crypto from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import * as repo from './auth-repository.js';
import { createAuthService } from './auth-service.js';
import { createAuthController } from './auth-controller.js';
import { withTransaction } from '../../infra/db.js';
import { connectRedis, keys, redis } from '../../infra/redis.js';
import { sms } from '../../infra/sms.js';
import { getAccessSecret } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error-handler.js';

const DEV_JWT_REFRESH_SECRET = 'dev-local-refresh-secret';
const OTP_TTL_SECONDS = 300;
const OTP_RATE_WINDOW_SECONDS = 600;
const OTP_MAX_REQUESTS = 3;
const OTP_COOLDOWN_SECONDS = 45;
const RESET_TOKEN_TTL_SECONDS = 600;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

function getRefreshSecret() {
  return process.env.JWT_REFRESH_SECRET || DEV_JWT_REFRESH_SECRET;
}

export function createJwtTokenProvider({
  accessSecret = getAccessSecret(),
  refreshSecret = getRefreshSecret(),
  accessExpiresIn = process.env.JWT_ACCESS_EXPIRES_IN || '15m',
  refreshExpiresIn = process.env.JWT_REFRESH_EXPIRES_IN || '30d',
} = {}) {
  return {
    issueAccess(user) {
      return jwt.sign(
        { sub: user.user_id, role: user.role, phone: user.phone, type: 'access' },
        accessSecret,
        { expiresIn: accessExpiresIn }
      );
    },
    issueRefresh(user) {
      return jwt.sign(
        {
          sub: user.user_id,
          role: user.role,
          type: 'refresh',
          jti: crypto.randomUUID(),
        },
        refreshSecret,
        { expiresIn: refreshExpiresIn }
      );
    },
    verifyRefresh(token) {
      const payload = jwt.verify(token, refreshSecret);
      if (!payload || payload.type !== 'refresh' || !payload.sub || !payload.role) {
        throw new Error('Invalid refresh token payload');
      }
      return payload;
    },
  };
}

export function createRedisOtpStore(client = redis) {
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

      await client.set(key, code, 'EX', OTP_TTL_SECONDS);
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
      const stored = await client.get(key);
      if (!stored || stored !== code) {
        return false;
      }
      await client.del(key);
      return true;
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
      await client.del(key);
      return true;
    },
  };
}

export function createRedisRefreshStore(client = redis, ttlSeconds = REFRESH_TTL_SECONDS) {
  return {
    async save(tokenHash, meta) {
      await connectRedis(client);
      const rtKey = keys.refreshToken(tokenHash);
      const setKey = keys.userRefreshSet(meta.user_id);
      await client.set(rtKey, JSON.stringify(meta), 'EX', ttlSeconds);
      await client.sadd(setKey, tokenHash);
      await client.expire(setKey, ttlSeconds);
    },

    async consume(tokenHash) {
      await connectRedis(client);
      const rtKey = keys.refreshToken(tokenHash);
      const raw = await client.get(rtKey);
      if (!raw) return null;
      await client.del(rtKey);
      const parsed = JSON.parse(raw);
      await client.srem(keys.userRefreshSet(parsed.user_id), tokenHash);
      return parsed;
    },

    async revoke(tokenHash) {
      await connectRedis(client);
      const rtKey = keys.refreshToken(tokenHash);
      const raw = await client.get(rtKey);
      await client.del(rtKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        await client.srem(keys.userRefreshSet(parsed.user_id), tokenHash);
      }
    },

    async revokeAllForUser(userId) {
      await connectRedis(client);
      const setKey = keys.userRefreshSet(userId);
      const hashes = await client.smembers(setKey);
      if (hashes.length > 0) {
        const rtKeys = hashes.map((h) => keys.refreshToken(h));
        await client.del(...rtKeys);
      }
      await client.del(setKey);
    },
  };
}

export function createDefaultAuthService() {
  return createAuthService({
    repo,
    sms,
    hasher: {
      hash: (plain) => bcrypt.hash(plain, 10),
      compare: (plain, hashed) => bcrypt.compare(plain, hashed),
    },
    tokens: createJwtTokenProvider(),
    otpStore: createRedisOtpStore(),
    refreshStore: createRedisRefreshStore(),
    withTransaction,
  });
}

export function createAuthRouter({ service = createDefaultAuthService() } = {}) {
  const router = Router();
  const controller = createAuthController(service);

  router.post('/register', controller.register);
  router.post('/verify-otp', controller.verifyOtp);
  router.post('/login', controller.login);
  router.post('/refresh', controller.refresh);
  router.post('/logout', controller.logout);
  router.post('/forgot-password', controller.forgotPassword);
  router.post('/reset-password', controller.resetPassword);

  return router;
}
