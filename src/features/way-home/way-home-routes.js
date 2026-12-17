import express from 'express';

import { requireAuth } from '../../middleware/auth.js';
import { blockAdmin, requireConsent } from '../../middleware/rbac.js';

import { createWayHomeController } from './way-home-controller.js';
import { createWayHomeService } from './way-home-service.js';

// Read-only route: no mobile gate and no idempotency.
export function createWayHomeRouter({
  directions,
  service = createWayHomeService({ directions }),
  controller = createWayHomeController({ service }),
  authMiddleware = requireAuth,
} = {}) {
  const router = express.Router();

  router.use(authMiddleware, blockAdmin);

  router.get(
    '/route',
    controller.parseRouteRequest,
    controller.requireLocationConsent(requireConsent('share_location')),
    controller.route
  );

  return router;
}

export default createWayHomeRouter;
