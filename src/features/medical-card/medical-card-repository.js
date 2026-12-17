import { query as defaultQuery } from '../../infra/db.js';

// Write helpers take the transaction client explicitly.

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

    async lockElder(client, elderId) {
      const result = await client.query(
        `SELECT user_id
           FROM elder_user
           WHERE user_id = $1
           FOR UPDATE`,
        [elderId]
      );

      return result.rowCount > 0;
    },

    async findCaregiverName(client, caregiverId) {
      const result = await client.query(
        `SELECT name
           FROM caregiver
           WHERE caregiver_id = $1`,
        [caregiverId]
      );

      return result.rows[0]?.name ?? null;
    },

    async updateElderCard(client, elderId, { bloodType, emergencyNotes, updatedBy }) {
      await client.query(
        `UPDATE elder_user
           SET blood_type = COALESCE($2, blood_type),
               emergency_notes = CASE WHEN $3::boolean THEN $4 ELSE emergency_notes END,
               medical_updated_at = NOW(),
               medical_updated_by = $5
           WHERE user_id = $1`,
        [
          elderId,
          bloodType ?? null,
          emergencyNotes !== undefined,
          emergencyNotes === '' ? null : (emergencyNotes ?? null),
          updatedBy,
        ]
      );
    },

    async replaceAllergies(client, elderId, allergies) {
      await client.query('DELETE FROM elder_allergy WHERE user_id = $1', [elderId]);

      for (const { name, severity } of allergies) {
        await client.query(
          `INSERT INTO elder_allergy (user_id, allergy_name, severity)
             VALUES ($1, $2, $3)`,
          [elderId, name, severity]
        );
      }
    },

    async replaceConditions(client, elderId, conditions) {
      await client.query('DELETE FROM elder_chronic_condition WHERE user_id = $1', [elderId]);

      for (const name of conditions) {
        await client.query(
          `INSERT INTO elder_chronic_condition (user_id, condition_name)
             VALUES ($1, $2)`,
          [elderId, name]
        );
      }
    },

    async setPrimaryDoctor(client, elderId, caregiverId, doctor) {
      await client.query(
        `UPDATE treating_doctor
           SET is_primary = false
           WHERE user_id = $1
             AND is_primary = true`,
        [elderId]
      );

      await client.query(
        `INSERT INTO treating_doctor (
             user_id,
             created_by_caregiver_id,
             doctor_name,
             doctor_specialty,
             doctor_phone,
             is_primary
           )
           VALUES ($1, $2, $3, $4, $5, true)
           ON CONFLICT (user_id, doctor_phone) DO UPDATE
           SET doctor_name = EXCLUDED.doctor_name,
               doctor_specialty = EXCLUDED.doctor_specialty,
               is_primary = true`,
        [elderId, caregiverId, doctor.name, doctor.specialty, doctor.phone]
      );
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
