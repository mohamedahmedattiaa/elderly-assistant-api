import { requireConsent } from '../../middleware/rbac.js';

import { isUuid, notificationError } from './notifications-schemas.js';

export function createNotificationsController({ service, consent = requireConsent }) {
  // Resolves and authorizes the target elder. An elder omitting elder_id acts on
  // their own notifications and can never act for another elder. A caregiver
  // needs an approved link (read_only); the mobile gate has already run for
  // writes, and caregivers are scoped to their own rows in the repository.
  function authorizeElder(req, res, next) {
    const source = req.method === 'GET' ? (req.query ?? {}) : (req.body ?? {});
    const elderId =
      source.elder_id === undefined && req.user.role === 'elder'
        ? req.user.user_id
        : source.elder_id;

    if (!isUuid(elderId)) {
      return next(notificationError(400, 'INVALID_ELDER_ID', 'Invalid elder ID'));
    }

    if (req.user.role === 'elder') {
      if (req.user.user_id !== elderId) {
        return next(notificationError(403, 'FORBIDDEN', 'Access denied'));
      }
      req.params.elderId = elderId;
      return next();
    }

    if (req.user.role !== 'family') {
      return next(notificationError(403, 'FORBIDDEN', 'Access denied'));
    }

    req.params.elderId = elderId;
    return consent('read_only')(req, res, next);
  }

  return {
    authorizeElder,

    async list(req, res, next) {
      try {
        const result = await service.listNotifications(
          req.params.elderId,
          req.query.category,
          req.user
        );

        return res.json(result);
      } catch (error) {
        return next(error);
      }
    },

    async readAll(req, res, next) {
      try {
        const result = await service.markAllRead(req.params.elderId, req.user);

        return res.json(result);
      } catch (error) {
        return next(error);
      }
    },
  };
}
