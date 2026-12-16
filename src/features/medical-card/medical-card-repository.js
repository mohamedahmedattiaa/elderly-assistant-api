import { query as defaultQuery } from '../../infra/db.js';

export function createMedicalCardRepository({ query = defaultQuery } = {}) {
  return {
    async findElderCard(elderId) {
      const result = await query(
        `SELECT
           user_id,
           name,
           blood_type,
           emergency_notes,
           medical_updated_at,
           medical_updated_by
         FROM elder_user
         WHERE user_id = $1`,
        [elderId]
      );

      return result.rows[0] || null;
    },

    async listAllergies(elderId) {
      const result = await query(
        `SELECT allergy_id, allergy_name, severity
           FROM elder_allergy
           WHERE user_id = $1`,
        [elderId]
      );

      return result.rows;
    },

    async listConditions(elderId) {
      const result = await query(
        `SELECT condition_id, condition_name
           FROM elder_chronic_condition
           WHERE user_id = $1`,
        [elderId]
      );

      return result.rows;
    },

    async listDoctors(elderId) {
      const result = await query(
        `SELECT doctor_id, doctor_name, doctor_specialty,
                  doctor_phone, is_primary
           FROM treating_doctor
           WHERE user_id = $1
           ORDER BY is_primary DESC, doctor_name`,
        [elderId]
      );

      return result.rows;
    },
  };
}
