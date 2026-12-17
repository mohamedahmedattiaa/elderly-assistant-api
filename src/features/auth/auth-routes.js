import { Router } from 'express';
import bcrypt from 'bcryptjs';
import * as repo from './auth-repository.js';
import { createAuthService } from './auth-service.js';
import { createAuthController } from './auth-controller.js';
import { withTransaction } from '../../infra/db.js';
import { createJwtTokenProvider } from '../../infra/jwt.js';
import { createRedisOtpStore } from '../../infra/otp-store.js';
import { createRedisRefreshStore } from '../../infra/refresh-store.js';
import { sms } from '../../infra/sms.js';
import { optionalAuth } from '../../middleware/auth.js';

export { createJwtTokenProvider, createRedisOtpStore, createRedisRefreshStore };

export function createDefaultAuthService({ demoReturnOtp = false } = {}) {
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
    demoReturnOtp,
  });
}

export function createAuthRouter({
  demoReturnOtp = false,
  service = createDefaultAuthService({ demoReturnOtp }),
  optionalAuthMiddleware = optionalAuth,
} = {}) {
  const router = Router();
  const controller = createAuthController(service);

  router.post('/register', controller.register);
  router.post('/verify-otp', controller.verifyOtp);
  router.post('/login', controller.login);
  router.post('/refresh', controller.refresh);
  router.post('/logout', optionalAuthMiddleware, controller.logout);
  router.post('/forgot-password', controller.forgotPassword);
  router.post('/reset-password', controller.resetPassword);

  return router;
}
