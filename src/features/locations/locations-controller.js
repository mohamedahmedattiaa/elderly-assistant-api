import { AppError } from '../../middleware/error-handler.js';

import { isUuid, locationError } from './locations-schemas.js';

export function createLocationsController({ service }) {
  return {
    // Resolves the elder whose location is being logged. An elder omitting
    // user_id logs their own; an elder can never log for someone else. The
    // resolved id is written back so consent and idempotency see it.
    resolveElder(req, _res, next) {
      const body = req.body ?? {};
      const elderId =
        body.user_id === undefined && req.user.role === 'elder' ? req.user.user_id : body.user_id;

      if (!isUuid(elderId)) {
        return next(locationError(400, 'INVALID_USER_ID', 'Invalid user ID'));
      }

      if (req.user.role === 'elder' && req.user.user_id !== elderId) {
        return next(locationError(403, 'FORBIDDEN', 'Access denied'));
      }

      req.body = { ...body, user_id: elderId };
      req.params.elderId = elderId;
      return next();
    },

    // Caregivers need an approved link with share_location; elders have already
    // been checked against their own id above.
    requireLocationConsent(consentMiddleware) {
      return (req, res, next) =>
        req.user.role === 'family' ? consentMiddleware(req, res, next) : next();
    },

    // Only the elder can update their own home address.
    requireOwnHomeAddress(req, _res, next) {
      if (req.user.user_id !== req.params.elderId) {
        return next(
          new AppError(
            403,
            'FORBIDDEN',
            'يمكنك تحديث عنوان منزلك فقط',
            'You can only update your own home address'
          )
        );
      }

      return next();
    },

    async getHomeAddress(req, res, next) {
      try {
        return res.json(await service.getHomeAddress(req.params.elderId));
      } catch (error) {
        return next(error);
      }
    },

    async updateHomeAddress(req, res, next) {
      try {
        return res.json(await service.updateHomeAddress(req.params.elderId, req.body));
      } catch (error) {
        return next(error);
      }
    },

    async log(req, res, next) {
      try {
        const location = await service.logLocation(req.body.user_id, req.body);

        return res.status(201).json({
          message: 'Location logged successfully',
          location,
        });
      } catch (error) {
        return next(error);
      }
    },
  };
}
