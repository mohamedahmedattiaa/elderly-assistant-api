import { checkinError, isUuid } from './checkins-schemas.js';

export function createCheckinsController({ service }) {
  return {
    // Only the elder can submit a check-in. An elder omitting user_id checks in
    // for themselves; a caregiver is refused whatever their link or consent.
    authorize(req, _res, next) {
      const body = req.body ?? {};
      const elderId =
        body.user_id === undefined && req.user.role === 'elder' ? req.user.user_id : body.user_id;

      if (!isUuid(elderId)) {
        return next(checkinError(400, 'INVALID_USER_ID', 'Invalid elder ID'));
      }

      if (req.user.role === 'elder') {
        if (req.user.user_id !== elderId) {
          return next(checkinError(403, 'FORBIDDEN', 'Access denied'));
        }
      } else if (req.user.role === 'family') {
        // No consent permission authorizes a caregiver to create a check-in:
        // `read_only` is read access, and the documented flow is "elder submits
        // check-in". Fail closed until a reviewer defines a caregiver permission.
        return next(
          checkinError(
            403,
            'CAREGIVER_CHECKIN_NOT_PERMITTED',
            'Check-ins can only be submitted by the elder'
          )
        );
      } else {
        return next(checkinError(403, 'FORBIDDEN', 'Access denied'));
      }

      req.body = { ...body, user_id: elderId };
      return next();
    },

    async create(req, res, next) {
      try {
        const elderId = req.body.user_id;
        const checkin = await service.createCheckin(elderId, req.body);

        await service.publishStatus(elderId, checkin);

        return res.status(201).json({
          message: 'Check-in created successfully',
          checkin,
        });
      } catch (error) {
        return next(error);
      }
    },
  };
}
