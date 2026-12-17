import { Router } from 'express';
import { createFastApiClient } from '../../infra/ai/fastApiClient.js';
import { createNoopSocketGateway } from '../../infra/socket.js';
import { requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { blockAdmin, requireRole } from '../../middleware/rbac.js';
import { createOptionalAudioUpload, createVoiceController } from './voice-controller.js';
import { createVoiceRepository } from './voice-repository.js';
import { createVoiceService } from './voice-service.js';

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
} = {}) {
  const controller = createVoiceController(service);
  const optionalAudioUpload = createOptionalAudioUpload();
  const router = Router();

  router.use(authMiddleware, blockAdmin, requireRole('elder'));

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
