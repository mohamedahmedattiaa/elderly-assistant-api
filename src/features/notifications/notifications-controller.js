import { requireConsent } from '../../middleware/rbac.js';

import { isUuid, notificationError } from './notifications-schemas.js';

export function createNotificationsController({ service, consent = requireConsent }) {
  function authorizeElder(req, res, next, { write = false } = {}) {
    const elderId = req.method === 'GET' ? req.query.elder_id : req.body.elder_id;

    if (!isUuid(elderId)) {
      return next(notificationError(400, 'INVALID_ELDER_ID', 'Invalid elder ID'));
    }

    if (req.user.role === 'elder') {
      if (req.user.user_id !== elderId) {
        return next(notificationError(403, 'FORBIDDEN', 'Access denied'));
      }
      return next();
    }

    if (req.user.role !== 'family') {
      return next(notificationError(403, 'FORBIDDEN', 'Access denied'));
    }

    if (write) {
      // No consent permission authorizes a caregiver to change notification state:
      // `read_only` is read access, and notifications have no per-caregiver read
      // state. Fail closed until a reviewer defines the caregiver semantics.
      return next(
        notificationError(
          403,
          'CAREGIVER_NOTIFICATION_WRITE_NOT_PERMITTED',
          'Only the elder can mark notifications as read'
        )
      );
    }

    req.params.elderId = elderId;
    return consent('read_only')(req, res, next);
  }

  return {
    authorizeElder,

    authorizeElderWrite(req, res, next) {
      return authorizeElder(req, res, next, { write: true });
    },

    async list(req, res, next) {
      try {
        const result = await service.listNotifications(req.query.elder_id, req.query.category);

        return res.json(result);
      } catch (error) {
        return next(error);
      }
    },

    async readAll(req, res, next) {
      try {
        const result = await service.markAllRead(req.body.elder_id);

        return res.json(result);
      } catch (error) {
        return next(error);
      }
    },
  };
}
