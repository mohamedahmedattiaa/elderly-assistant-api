import { pool } from '../../infra/db.js';

export async function findAppointmentOwner(appointmentId, client = pool) {
  const result = await client.query(
    `SELECT user_id
       FROM visit_plan
       WHERE appointment_id = $1`,
    [appointmentId]
  );

  return result.rows[0] || null;
}

export async function listAppointmentsForElder(elderId, client = pool) {
  const result = await client.query(
    `SELECT
             v.appointment_id,
             v.user_id,
             v.hospital_id,
             h.name AS hospital_name,
             h.address AS hospital_address,
             v.doctor_name,
             v.department,
             v.specialty,
             v.scheduled_at,
             v.companion_name,
             v.companion_relation,
             v.companion_phone,
             v.family_note,
             v.reminder_enabled,
             v.status
           FROM visit_plan v
           LEFT JOIN saved_hospital h
             ON h.hospital_id = v.hospital_id
           WHERE v.user_id = $1
           ORDER BY v.scheduled_at ASC`,
    [elderId]
  );

  return result.rows;
}

export async function hospitalExistsForElder(client, hospitalId, elderId) {
  const result = await client.query(
    `SELECT hospital_id
               FROM saved_hospital
               WHERE hospital_id = $1
                 AND user_id = $2`,
    [hospitalId, elderId]
  );

  return result.rowCount > 0;
}

export async function insertAppointment(client, values) {
  const result = await client.query(
    `INSERT INTO visit_plan (
               user_id,
               created_by_caregiver_id,
               hospital_id,
               doctor_name,
               department,
               specialty,
               scheduled_at,
               companion_name,
               companion_relation,
               companion_phone,
               family_note,
               reminder_enabled
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             RETURNING *`,
    values
  );

  return result.rows[0];
}

const UPDATABLE_COLUMNS = [
  'doctor_name',
  'hospital_id',
  'department',
  'specialty',
  'scheduled_at',
  'companion_name',
  'companion_relation',
  'companion_phone',
  'family_note',
  'reminder_enabled',
];

export async function updateUpcomingAppointment(client, appointmentId, elderId, body) {
  const updates = UPDATABLE_COLUMNS.filter((key) => body[key] !== undefined);

  const values = [];
  const sets = updates.map((key) => {
    let value = body[key];

    if (typeof value === 'string') {
      value = value.trim();
    }

    if (key === 'scheduled_at') {
      value = new Date(value).toISOString();
    }

    values.push(value);
    return `${key} = $${values.length}`;
  });

  values.push(appointmentId, elderId);

  const result = await client.query(
    `UPDATE visit_plan
             SET ${sets.join(', ')}
             WHERE appointment_id = $${values.length - 1}
               AND user_id = $${values.length}
               AND status = 'upcoming'
             RETURNING *`,
    values
  );

  return result.rows[0] || null;
}

export async function cancelUpcomingAppointment(client, appointmentId, elderId) {
  const result = await client.query(
    `UPDATE visit_plan
             SET status = 'cancelled'
             WHERE appointment_id = $1
               AND user_id = $2
               AND status = 'upcoming'
             RETURNING *`,
    [appointmentId, elderId]
  );

  return result.rows[0] || null;
}

export async function findApprovedCaregiverIds(elderId, client = pool) {
  const result = await client.query(
    `SELECT caregiver_id
       FROM elder_caregiver_link
       WHERE user_id = $1
         AND consent_status = 'approved'`,
    [elderId]
  );

  return result.rows.map((row) => row.caregiver_id);
}
