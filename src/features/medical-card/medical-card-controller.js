import { AppError } from '../../middleware/error-handler.js';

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

    // Writes remain disabled until the full update is implemented.
    updateUnavailable(_req, _res, next) {
      return next(
        new AppError(
          503,
          'MEDICAL_CARD_UPDATE_UNAVAILABLE',
          'تحديث البطاقة الطبية غير متاح حتى تحديد دلالة شدة الحساسية',
          'Medical card updates are unavailable until allergy severity semantics are defined'
        )
      );
    },
  };
}
