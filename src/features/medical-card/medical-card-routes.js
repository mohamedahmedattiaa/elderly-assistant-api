import express from 'express';

import { query as defaultQuery } from '../../infra/db.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  blockAdmin,
  requireConsent,
  requireRole,
  requireMobileClientAuthorization,
} from '../../middleware/rbac.js';

import { createMedicalCardController } from './medical-card-controller.js';
import { createMedicalCardRepository } from './medical-card-repository.js';
import { createMedicalCardService } from './medical-card-service.js';

// Mounted on /api/elders after DEMO-4's emergency-contacts router.
export function createMedicalCardRouter({
  query = defaultQuery,
  repo = createMedicalCardRepository({ query }),
  service = createMedicalCardService({ repo }),
  controller = createMedicalCardController({ service }),
  authMiddleware = requireAuth,
} = {}) {
  const router = express.Router();

  // Authenticated; admin accounts are not allowed to see medical cards.
  router.use(authMiddleware, blockAdmin);

  // GET Medical Card
  // Elder can access their own card. Family requires an approved link.
  router.get('/:elderId/medical-card', requireConsent('read_only'), controller.getMedicalCard);

  router.put(
    '/:elderId/medical-card',
    requireRole('family'),
    requireMobileClientAuthorization,
    requireConsent('read_only'),
    controller.validateUpdate,
    controller.updateMedicalCard
  );

  return router;
}
