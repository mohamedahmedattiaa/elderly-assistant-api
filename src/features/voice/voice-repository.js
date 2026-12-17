import { query, withTransaction } from '../../infra/db.js';
import { UUID_REGEX } from '../../utils/validate.js';

export function createVoiceRepository({ queryFn = query, transaction = withTransaction } = {}) {
  return {
    async findElderVoiceProfile(elderId) {
      const { rows } = await queryFn(
        `SELECT user_id, name, voice_persona, speech_speed
         FROM elder_user
         WHERE user_id = $1`,
        [elderId]
      );
      return rows[0] || null;
    },

    async updateElderVoiceSettings(elderId, { voicePersona, speechSpeed }) {
      const { rows } = await queryFn(
        `UPDATE elder_user
         SET voice_persona = COALESCE($2, voice_persona),
             speech_speed = COALESCE($3, speech_speed)
         WHERE user_id = $1
         RETURNING user_id, name, voice_persona, speech_speed`,
        [elderId, voicePersona ?? null, speechSpeed ?? null]
      );
      return rows[0] || null;
    },

    // Strictly excludes phone numbers from contacts per integration boundary rule D5.
    async buildElderContext(elderId) {
      const [elderRes, medsRes, contactsRes, visitRes, doctorRes] = await Promise.all([
        queryFn('SELECT user_id, name FROM elder_user WHERE user_id = $1', [elderId]),
        queryFn(
          `SELECT reminder_id, type, title, dosage, scheduled_time, status, remaining_pills
           FROM reminder
           WHERE user_id = $1
           ORDER BY scheduled_time ASC`,
          [elderId]
        ),
        queryFn(
          `SELECT contact_id, name, relation, priority_order, is_emergency_contact
           FROM emergency_contact
           WHERE user_id = $1 AND is_emergency_contact = true
           ORDER BY priority_order ASC`,
          [elderId]
        ),
        queryFn(
          `SELECT v.appointment_id, v.doctor_name, v.specialty, v.scheduled_at,
                  v.companion_name, h.name AS hospital_name
           FROM visit_plan v
           LEFT JOIN saved_hospital h ON h.hospital_id = v.hospital_id
           WHERE v.user_id = $1
             AND v.status = 'upcoming'
             AND v.scheduled_at >= now()
           ORDER BY v.scheduled_at ASC
           LIMIT 1`,
          [elderId]
        ),
        queryFn(
          `SELECT doctor_name
           FROM treating_doctor
           WHERE user_id = $1 AND is_primary = true
           LIMIT 1`,
          [elderId]
        ),
      ]);

      const elder = elderRes.rows[0] || null;
      const firstName = elder?.name ? String(elder.name).trim().split(/\s+/)[0] : '';
      const contacts = contactsRes.rows || [];
      const medications = medsRes.rows || [];

      return {
        first_name: firstName,
        timezone: 'Africa/Cairo',
        now: new Date().toISOString(),
        primary_contact_name: contacts[0]?.name || null,
        treating_doctor_name: doctorRes.rows[0]?.doctor_name || null,
        active_medications: medications.map((m) => m.title),
        medications: medications.map((m) => ({
          reminder_id: m.reminder_id,
          title: m.title,
          dosage: m.dosage,
          scheduled_time: m.scheduled_time,
          status: m.status,
          remaining_pills: m.remaining_pills,
        })),
        contacts: contacts.map((c) => ({
          contact_id: c.contact_id,
          name: c.name,
          relation: c.relation,
          priority_order: c.priority_order,
        })),
        next_visit: visitRes.rows[0] || null,
      };
    },

    async findContactPhoneById(elderId, contactId) {
      if (typeof contactId !== 'string' || !UUID_REGEX.test(contactId)) {
        return null;
      }
      const { rows } = await queryFn(
        `SELECT phone
         FROM emergency_contact
         WHERE user_id = $1 AND contact_id = $2
         LIMIT 1`,
        [elderId, contactId]
      );
      return rows[0]?.phone || null;
    },

    async insertVoiceInteraction({
      userId,
      transcript,
      detectedIntent,
      entities = {},
      responseText,
      voicePersona = 'warm',
    }) {
      const { rows } = await queryFn(
        `INSERT INTO voice_interaction (
           user_id, transcript, detected_intent, entities_json, response_text, voice_persona
         ) VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         RETURNING interaction_id, user_id, transcript, detected_intent, entities_json,
                   response_text, voice_persona, timestamp`,
        [userId, transcript, detectedIntent, JSON.stringify(entities), responseText, voicePersona]
      );
      return rows[0] || null;
    },

    async logVoiceDose(elderId, { elderName, reminderId = null, medicationTitle = null }) {
      return transaction(async (client) => {
        let target = null;

        if (typeof reminderId === 'string' && UUID_REGEX.test(reminderId)) {
          const { rows } = await client.query(
            `SELECT * FROM reminder
             WHERE reminder_id = $1 AND user_id = $2
             FOR UPDATE`,
            [reminderId, elderId]
          );
          target = rows[0] || null;
        } else if (medicationTitle) {
          const { rows } = await client.query(
            `SELECT * FROM reminder
             WHERE user_id = $1
               AND status = 'pending'
               AND LOWER(title) = LOWER($2)
             ORDER BY scheduled_time ASC
             LIMIT 1
             FOR UPDATE`,
            [elderId, medicationTitle]
          );
          target = rows[0] || null;
        }

        if (!target || target.status === 'completed') {
          return null;
        }

        const nextPills =
          target.type === 'med' && target.remaining_pills != null
            ? Math.max(0, Number(target.remaining_pills) - 1)
            : target.remaining_pills;

        const { rows: updatedRows } = await client.query(
          `UPDATE reminder
           SET status = 'completed',
               completed_at = now(),
               logged_by = 'elder',
               logged_by_name = $2,
               remaining_pills = $3
           WHERE reminder_id = $1
           RETURNING *`,
          [target.reminder_id, elderName, nextPills]
        );

        const updated = updatedRows[0] || null;

        if (updated && updated.type === 'med' && nextPills != null && nextPills <= 5) {
          await client.query(
            `INSERT INTO notification (user_id, type, content, target_screen, reference_id, delivered_at, status)
             VALUES ($1, 'stock', $2, 'medications', $3, now(), 'unread')`,
            [
              elderId,
              `تنبيه مخزون منخفض: متبقي ${nextPills} حبة من ${updated.title}`,
              updated.reminder_id,
            ]
          );
        }

        return updated;
      });
    },

    async createVoiceReminder(elderId, { title, scheduledTime = '09:00:00', dosage = null }) {
      const { rows } = await queryFn(
        `INSERT INTO reminder (user_id, type, title, dosage, scheduled_time, repeat_pattern, status)
         VALUES ($1, 'med', $2, $3, $4, 'daily', 'pending')
         RETURNING *`,
        [elderId, title, dosage, scheduledTime]
      );
      return rows[0] || null;
    },

    async findCaregiverIdsForMedSync(elderId) {
      const { rows } = await queryFn(
        `SELECT caregiver_id
         FROM elder_caregiver_link
         WHERE user_id = $1
           AND consent_status = 'approved'
           AND share_meds = true`,
        [elderId]
      );
      return rows.map((r) => r.caregiver_id);
    },
  };
}
