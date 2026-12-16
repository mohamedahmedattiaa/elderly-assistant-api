import express from 'express';

import { query as defaultQuery } from '../../infra/db.js';
import { createNoopSocketGateway } from '../../infra/socket.js';
import { requireAuth } from '../../middleware/auth.js';
import { blockAdmin } from '../../middleware/rbac.js';
import { idempotency } from '../../middleware/idempotency.js';

import { createCheckinsController } from './checkins-controller.js';
import { createCheckinsRepository } from './checkins-repository.js';
import { createCheckinsService } from './checkins-service.js';

export function createCheckinsRouter({
  socket = createNoopSocketGateway(),
  query = defaultQuery,
  repo = createCheckinsRepository({ query }),
  service = createCheckinsService({ repo, socket }),
  controller = createCheckinsController({ service }),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
} = {}) {
  const router = express.Router();

  router.use(authMiddleware, blockAdmin);

  // Only elders create check-ins (caregivers are refused in authorize).
  // Idempotency-Key is optional and applies to this creation route only.
  router.post('/', controller.authorize, idempotencyMiddleware, controller.create);

  return router;
}

export default createCheckinsRouter;
