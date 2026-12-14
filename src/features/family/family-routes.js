import { Router } from 'express';
import * as repo from './family-repository.js';
import { createFamilyService } from './family-service.js';
import { createFamilyController } from './family-controller.js';
import { withTransaction } from '../../infra/db.js';
import { createNoopSocketGateway } from '../../infra/socket.js';
import { requireAuth } from '../../middleware/auth.js';
import { blockAdmin, requireRole } from '../../middleware/rbac.js';
import { idempotency } from '../../middleware/idempotency.js';

export function createFamilyRouter({
  service,
  socket = createNoopSocketGateway(),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
} = {}) {
  const familyService =
    service ||
    createFamilyService({
      repo,
      socket,
      withTransaction,
    });

  const controller = createFamilyController(familyService);
  const router = Router();

  router.post(
    '/link-request',
    authMiddleware,
    blockAdmin,
    requireRole('family'),
    idempotencyMiddleware,
    controller.createLinkRequest
  );

  router.patch(
    '/link-request/:requestId',
    authMiddleware,
    blockAdmin,
    requireRole('elder'),
    idempotencyMiddleware,
    controller.respondToLinkRequest
  );

  router.get('/elders', authMiddleware, blockAdmin, requireRole('family'), controller.listElders);

  router.get(
    '/permissions',
    authMiddleware,
    blockAdmin,
    requireRole('elder', 'family'),
    controller.getPermissions
  );

  router.put(
    '/permissions',
    authMiddleware,
    blockAdmin,
    requireRole('elder', 'family'),
    controller.updatePermissions
  );

  return router;
}
