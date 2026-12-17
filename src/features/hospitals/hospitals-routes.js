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

import { createHospitalsController } from './hospitals-controller.js';
import { createHospitalsService } from './hospitals-service.js';

// Hospital phone numbers may be landlines, so the app-wide mobile (E.164)
// normalizer must not run on /api/hospitals. The exemption is exact: a path
// such as /api/hospitals-extra is still normalized.
const HOSPITALS_PATH = /^\/api\/hospitals(\/|$)/;

export function skipsMobilePhoneNormalization(req) {
  return HOSPITALS_PATH.test(req.path);
}

export function createHospitalsRouter({
  socket = createNoopSocketGateway(),
  service = createHospitalsService({ socket }),
  controller = createHospitalsController({ service }),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
} = {}) {
  const hospitalsRouter = express.Router();

  hospitalsRouter.use(authMiddleware, blockAdmin);

  // GET /saved
  // Supports elder_id or user_id, plus optional search filters.
  hospitalsRouter.get(
    '/saved',
    requireRole('elder', 'family'),
    controller.setElderFromQuery,
    controller.validateElderId,
    requireConsent('read_only'),
    controller.listSaved
  );

  // POST /
  // Add a saved hospital: family caregiver only. Idempotency-Key is optional and
  // applies to creation only.
  hospitalsRouter.post(
    '/',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.setElderFromBody,
    controller.validateElderId,
    requireConsent('read_only'),
    idempotencyMiddleware,
    controller.create
  );

  // DELETE /:hospitalId
  hospitalsRouter.delete(
    '/:hospitalId',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.loadHospital,
    requireConsent('read_only'),
    controller.remove
  );

  // PUT /:hospitalId
  hospitalsRouter.put(
    '/:hospitalId',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.loadHospital,
    requireConsent('read_only'),
    controller.update
  );

  return hospitalsRouter;
}

export default createHospitalsRouter;
