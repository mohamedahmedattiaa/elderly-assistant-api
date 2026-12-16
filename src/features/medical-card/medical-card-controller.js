import { AppError } from '../../middleware/error-handler.js';
import { validate } from '../../utils/validate.js';

import { updateMedicalCardSchema } from './medical-card-schemas.js';

export function createMedicalCardController({ service }) {
  return {
    async getMedicalCard(req, res, next) {
      try {
        const card = await service.getMedicalCard(req.params.elderId);
        return res.json(card);
      } catch (error) {
        return next(error);
      }
    },

    validateUpdate(req, _res, next) {
      try {
        const body = validate(updateMedicalCardSchema, req.body ?? {});

        // The URL names the elder; a body elder_id that disagrees is refused.
        if (
          body.elder_id !== undefined &&
          body.elder_id.toLowerCase() !== req.params.elderId.toLowerCase()
        ) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            'البيانات المدخلة غير صالحة',
            'elder_id: must match the elder in the URL'
          );
        }

        req.body = body;
        return next();
      } catch (error) {
        return next(error);
      }
    },

    async updateMedicalCard(req, res, next) {
      try {
        const card = await service.updateMedicalCard(
          req.params.elderId,
          req.user.user_id,
          req.body
        );
        return res.json(card);
      } catch (error) {
        return next(error);
      }
    },
  };
}
