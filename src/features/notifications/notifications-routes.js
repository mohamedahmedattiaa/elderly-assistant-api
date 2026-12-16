import express from 'express';

import { query as defaultQuery } from '../../infra/db.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  blockAdmin,
  requireMobileClientAuthorization,
  requireRole,
} from '../../middleware/rbac.js';

import { createNotificationsController } from './notifications-controller.js';
import { createNotificationsRepository } from './notifications-repository.js';
import { createNotificationsService } from './notifications-service.js';

export function createNotificationsRouter({
  query = defaultQuery,
  repo = createNotificationsRepository({ query }),
  service = createNotificationsService({ repo }),
  controller = createNotificationsController({ service }),
  authMiddleware = requireAuth,
} = {}) {
  const router = express.Router();

  router.use(authMiddleware, blockAdmin);

  router.get('/', controller.authorizeElder, controller.list);

  // A caregiver marks only the notifications addressed to them, from the mobile
  // app. No idempotency: this is a PATCH.
  router.patch(
    '/read-all',
    requireRole('elder', 'family'),
    requireMobileClientAuthorization,
    controller.authorizeElder,
    controller.readAll
  );

  return router;
}

export default createNotificationsRouter;
