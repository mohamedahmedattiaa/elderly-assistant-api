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

import { createRemindersController } from './reminders-controller.js';
import { createRemindersService } from './reminders-service.js';

export function createRemindersRouter({
  socket = createNoopSocketGateway(),
  service = createRemindersService({ socket }),
  scanService,
  controller = createRemindersController({ service, scanService }),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
} = {}) {
  const router = express.Router();

  router.use(authMiddleware, blockAdmin);

  // Scan medication box. The mobile gate runs before the upload is parsed.
  router.post(
    '/scan-box',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.scanUpload,
    controller.setScanElder,
    requireConsent('share_meds'),
    controller.scanBox
  );

  // Get reminders
  router.get(
    '/',
    requireRole('family', 'elder'),
    controller.defaultElderToSelf,
    requireConsent('share_meds'),
    controller.validateGetReminders,
    controller.getReminders
  );

  // Create reminder
  router.post(
    '/',
    requireRole('family'),
    requireMobileClientAuthorization,
    requireConsent('share_meds'),
    idempotencyMiddleware,
    controller.validateCreateReminder,
    controller.createReminder
  );

  // Update reminder
  router.patch(
    '/:reminderId',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.loadReminderElder,
    requireConsent('share_meds'),
    idempotencyMiddleware,
    controller.validateUpdateReminder,
    controller.updateReminder
  );

  // Delete reminder
  router.delete(
    '/:reminderId',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.loadReminderElder,
    requireConsent('share_meds'),
    idempotencyMiddleware,
    controller.deleteReminder
  );

  // Log medication dose
  router.post(
    '/:reminderId/log-dose',
    requireRole('family', 'elder'),
    requireMobileClientAuthorization,
    controller.loadReminderElder,
    requireConsent('share_meds'),
    idempotencyMiddleware,
    controller.validateDoseStatus,
    controller.logDose
  );

  // Refill medication
  router.patch(
    '/:reminderId/refill',
    requireRole('family'),
    requireMobileClientAuthorization,
    controller.loadReminderElder,
    requireConsent('share_meds'),
    idempotencyMiddleware,
    controller.validateRefill,
    controller.refillReminder
  );

  return router;
}
