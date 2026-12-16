import { Router } from 'express';
import * as repo from './emergency-repository.js';
import { createEmergencyService } from './emergency-service.js';
import { createEmergencyController } from './emergency-controller.js';
import { withTransaction } from '../../infra/db.js';
import { createNoopSosQueue, DEFAULT_ESCALATION_DELAY_MS } from '../../infra/jobs/sos-queue.js';
import { createNoopSocketGateway } from '../../infra/socket.js';
import { createRedisSosStateStore } from '../../infra/sos-state-store.js';
import { requireAuth } from '../../middleware/auth.js';
import { blockAdmin, requireConsent, requireRole } from '../../middleware/rbac.js';
import { idempotency } from '../../middleware/idempotency.js';

export function createDefaultEmergencyService({
  socket = createNoopSocketGateway(),
  sosQueue = createNoopSosQueue(),
  sosStateStore = createRedisSosStateStore(),
  escalationDelayMs = DEFAULT_ESCALATION_DELAY_MS,
} = {}) {
  return createEmergencyService({
    repo,
    socket,
    sosQueue,
    sosStateStore,
    withTransaction,
    escalationDelayMs,
  });
}

export function createEmergencyRouter({
  service,
  socket = createNoopSocketGateway(),
  sosQueue = createNoopSosQueue(),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
} = {}) {
  const emergencyService = service || createDefaultEmergencyService({ socket, sosQueue });
  const controller = createEmergencyController(emergencyService);
  const router = Router();

  router.post(
    '/trigger',
    authMiddleware,
    blockAdmin,
    requireRole('elder'),
    idempotencyMiddleware,
    controller.trigger
  );

  // Must come BEFORE GET /:eventId
  router.get(
    '/active',
    authMiddleware,
    blockAdmin,
    requireRole('elder', 'family'),
    controller.getActive
  );

  router.get(
    '/:eventId',
    authMiddleware,
    blockAdmin,
    requireRole('elder', 'family'),
    controller.getById
  );

  router.patch(
    '/:eventId',
    authMiddleware,
    blockAdmin,
    requireRole('elder', 'family'),
    idempotencyMiddleware,
    controller.updateStatus
  );

  return router;
}

export function createEmergencyContactsRouter({
  service,
  socket = createNoopSocketGateway(),
  sosQueue = createNoopSosQueue(),
  authMiddleware = requireAuth,
  consentMiddleware = requireConsent,
  idempotencyMiddleware = idempotency,
} = {}) {
  const emergencyService = service || createDefaultEmergencyService({ socket, sosQueue });
  const controller = createEmergencyController(emergencyService);
  const router = Router();

  router.get(
    '/:elderId/emergency-contacts',
    authMiddleware,
    blockAdmin,
    consentMiddleware('read_only'),
    controller.listContacts
  );

  router.post(
    '/:elderId/emergency-contacts',
    authMiddleware,
    blockAdmin,
    consentMiddleware('share_sos'),
    idempotencyMiddleware,
    controller.addContact
  );

  // Must come BEFORE DELETE /:elderId/emergency-contacts/:contactId
  router.put(
    '/:elderId/emergency-contacts/order',
    authMiddleware,
    blockAdmin,
    consentMiddleware('share_sos'),
    controller.reorderContacts
  );

  router.delete(
    '/:elderId/emergency-contacts/:contactId',
    authMiddleware,
    blockAdmin,
    consentMiddleware('share_sos'),
    controller.deleteContact
  );

  return router;
}
