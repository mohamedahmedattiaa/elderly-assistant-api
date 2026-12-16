import { AppError } from '../../middleware/error-handler.js';

export function createMedicalCardService({ repo }) {
  return {
    async getMedicalCard(elderId) {
      const card = await repo.findElderCard(elderId);

      if (!card) {
        throw new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');
      }

      const [allergies, conditions, doctors] = await Promise.all([
        repo.listAllergies(elderId),
        repo.listConditions(elderId),
        repo.listDoctors(elderId),
      ]);

      const primaryDoctor = doctors.find((doctor) => doctor.is_primary) ?? null;

      return {
        elder_id: card.user_id,
        blood_type: card.blood_type,
        allergies: allergies.map((row) => row.allergy_name),
        chronic_conditions: conditions.map((row) => row.condition_name),
        doctor_name: primaryDoctor?.doctor_name ?? null,
        doctor_specialty: primaryDoctor?.doctor_specialty ?? null,
        doctor_phone: primaryDoctor?.doctor_phone ?? null,
        emergency_notes: card.emergency_notes,
        updated_at: card.medical_updated_at,
        updated_by_name: card.medical_updated_by,
      };
    },
  };
}
