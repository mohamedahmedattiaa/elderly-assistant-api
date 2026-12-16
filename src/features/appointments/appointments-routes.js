import express from 'express';

import { createNoopSocketGateway } from '../../infra/socket.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  blockAdmin,
  requireRole,
  requireConsent,
  requireMobileClientAuthorization,
} from '../../middleware/rbac.js';
import { idempotency } from '../../middleware/idempotency.js';

import { createAppointmentsController } from './appointments-controller.js';
import { createAppointmentsService } from './appointments-service.js';

export function createAppointmentsRouter({
  socket = createNoopSocketGateway(),
  service = createAppointmentsService({ socket }),
  controller = createAppointmentsController({ service }),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
} = {}) {
  const router = express.Router();

  router.use(authMiddleware, blockAdmin);

  // GET appointments
  router.get('/', controller.parseListQuery, requireConsent('read_only'), controller.list);

  // POST appointment. Idempotency-Key is optional and applies to creation only.
  router.post(
    '/',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.validateCreate,
    requireConsent('read_only'),
    idempotencyMiddleware,
    controller.create
  );

  // PATCH appointment
  router.patch(
    '/:id',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.loadAppointmentElder,
    requireConsent('read_only'),
    controller.update
  );

  // Cancel appointment
  router.patch(
    '/:id/cancel',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.loadAppointmentElder,
    requireConsent('read_only'),
    controller.cancel
  );

  return router;
}

export default createAppointmentsRouter;
