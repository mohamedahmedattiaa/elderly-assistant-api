import { Router } from 'express';
import { createFastApiClient } from '../../infra/ai/fastApiClient.js';
import { connectRedis, keys, redis } from '../../infra/redis.js';
import { createNoopSocketGateway } from '../../infra/socket.js';
import { requireAuth } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error-handler.js';
import { idempotency } from '../../middleware/idempotency.js';
import { blockAdmin, requireRole } from '../../middleware/rbac.js';
import { createOptionalAudioUpload, createVoiceController } from './voice-controller.js';
import { createVoiceRepository } from './voice-repository.js';
import { createVoiceService } from './voice-service.js';

export function createVoiceRateLimiter({ client = redis, limit = 30, windowSeconds = 60 } = {}) {
  return async (req, _res, next) => {
    const userId = req.user?.user_id || req.ip || 'anonymous';
    const key = keys.voiceRate(userId);

    try {
      await connectRedis(client);
      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, windowSeconds);
      }
      if (count > limit) {
        return next(
          new AppError(
            429,
            'RATE_LIMIT_EXCEEDED',
            'تم تجاوز الحد المسموح للطلبات الصوتية، حاول بعد دقيقة',
            'Voice rate limit exceeded (30 requests per minute)'
          )
        );
      }
    } catch (err) {
      // Fail open on Redis hiccup so emergency voice requests are not dropped
      console.error('[voice-rate-limit] redis error:', err);
    }

    return next();
  };
}

export function createDefaultVoiceService({
  repo = createVoiceRepository(),
  fastApiClient = createFastApiClient(),
  socket = createNoopSocketGateway(),
} = {}) {
  return createVoiceService({ repo, fastApiClient, socket });
}

export function createVoiceRouter({
  socket = createNoopSocketGateway(),
  fastApiClient = createFastApiClient(),
  service = createDefaultVoiceService({ socket, fastApiClient }),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
  rateLimitMiddleware = createVoiceRateLimiter(),
} = {}) {
  const controller = createVoiceController(service);
  const optionalAudioUpload = createOptionalAudioUpload();
  const router = Router();

  router.use(authMiddleware, blockAdmin, requireRole('elder'), rateLimitMiddleware);

  router.post('/interact', optionalAudioUpload, idempotencyMiddleware, controller.interact);
  router.post('/tts', controller.tts);

  return router;
}

export function createMeVoiceSettingsRouter({
  service = createDefaultVoiceService(),
  authMiddleware = requireAuth,
} = {}) {
  const controller = createVoiceController(service);
  const router = Router();

  router.use(authMiddleware, blockAdmin, requireRole('elder'));

  router.get('/voice-settings', controller.getSettings);
  router.put('/voice-settings', controller.updateSettings);

  return router;
}
