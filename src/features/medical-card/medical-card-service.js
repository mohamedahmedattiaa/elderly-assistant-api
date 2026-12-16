import { withTransaction } from '../../infra/db.js';
import { AppError } from '../../middleware/error-handler.js';

import { normalizeAllergies, normalizeConditions } from './medical-card-schemas.js';

const elderNotFound = () =>
  new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');

export function createMedicalCardService({ repo, transaction = withTransaction }) {
  const service = {
    // Applies a validated PUT in one transaction: any failure rolls everything
    // back. Omitted fields are untouched; allergies and conditions are replaced
    // wholesale ([] clears); a supplied doctor becomes the only primary doctor.
    // The acting caregiver comes from the authenticated user, never the body.
    async updateMedicalCard(elderId, caregiverId, body) {
      await transaction(async (client) => {
        if (!(await repo.lockElder(client, elderId))) {
          throw elderNotFound();
        }

        const caregiverName = await repo.findCaregiverName(client, caregiverId);
        if (!caregiverName) {
          throw new AppError(
            404,
            'CAREGIVER_NOT_FOUND',
            'حساب مقدم الرعاية غير موجود',
            'Caregiver account was not found'
          );
        }

        await repo.updateElderCard(client, elderId, {
          bloodType: body.blood_type,
          emergencyNotes: body.emergency_notes,
          updatedBy: caregiverName,
        });

        if (body.allergies !== undefined) {
          await repo.replaceAllergies(client, elderId, normalizeAllergies(body.allergies));
        }

        if (body.chronic_conditions !== undefined) {
          await repo.replaceConditions(
            client,
            elderId,
            normalizeConditions(body.chronic_conditions)
          );
        }

        if (body.doctor_name !== undefined) {
          await repo.setPrimaryDoctor(client, elderId, caregiverId, {
            name: body.doctor_name,
            specialty: body.doctor_specialty,
            phone: body.doctor_phone,
          });
        }
      });

      return service.getMedicalCard(elderId);
    },

    async getMedicalCard(elderId) {
      const card = await repo.findElderCard(elderId);

      if (!card) {
        throw elderNotFound();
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

  return service;
}
