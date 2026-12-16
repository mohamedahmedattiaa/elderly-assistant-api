import express from 'express';

import { query as defaultQuery } from '../../infra/db.js';
import { requireAuth } from '../../middleware/auth.js';
import { blockAdmin } from '../../middleware/rbac.js';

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

  router.patch('/read-all', controller.authorizeElderWrite, controller.readAll);

  return router;
}

export default createNotificationsRouter;
