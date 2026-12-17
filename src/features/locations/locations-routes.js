import express from 'express';

import { query as defaultQuery } from '../../infra/db.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  blockAdmin,
  requireConsent,
  requireMobileClientAuthorization,
  requireRole,
} from '../../middleware/rbac.js';
import { idempotency } from '../../middleware/idempotency.js';

import { createLocationsController } from './locations-controller.js';
import { createLocationsRepository } from './locations-repository.js';
import { createLocationsService } from './locations-service.js';

export function createLocationsRouter({
  query = defaultQuery,
  repo = createLocationsRepository({ query }),
  service = createLocationsService({ repo }),
  controller = createLocationsController({ service }),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
} = {}) {
  const router = express.Router();

  router.use(authMiddleware, blockAdmin);

  // POST /log. Elders log their own location; an approved caregiver with
  // share_location may log for the elder from the mobile app (the gate runs
  // before any consent lookup). Idempotency-Key is optional.
  router.post(
    '/log',
    requireRole('elder', 'family'),
    requireMobileClientAuthorization,
    controller.resolveElder,
    controller.requireLocationConsent(requireConsent('share_location')),
    idempotencyMiddleware,
    controller.log
  );

  return router;
}

// Mounted on /api/elders after the other elder routers. GET keeps its
// { home: {...} } response and share_location consent; PUT stays elder-only.
export function createHomeAddressRouter({
  query = defaultQuery,
  socket,
  repo = createLocationsRepository({ query }),
  service = createLocationsService({ repo, socket }),
  controller = createLocationsController({ service }),
  authMiddleware = requireAuth,
} = {}) {
  const router = express.Router();

  router.use(authMiddleware, blockAdmin);

  router.get('/:elderId/home-address', requireConsent('share_location'), controller.getHomeAddress);

  router.put(
    '/:elderId/home-address',
    requireRole('elder'),
    controller.requireOwnHomeAddress,
    controller.updateHomeAddress
  );

  return router;
}

export default createLocationsRouter;
