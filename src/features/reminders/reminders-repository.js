import { pool } from '../../infra/db.js';

export async function listRemindersForDate(elderId, date, client = pool) {
  const result = await client.query(
    `SELECT *
     FROM reminder
     WHERE user_id = $1
       AND start_date <= $2::date
       AND (
         duration_days IS NULL
         OR start_date + duration_days > $2::date
       )
     ORDER BY scheduled_time ASC`,
    [elderId, date]
  );

  return result.rows;
}

export async function findReminderOwner(reminderId, client = pool) {
  const result = await client.query(
    `SELECT user_id
     FROM reminder
     WHERE reminder_id = $1`,
    [reminderId]
  );

  return result.rows[0] || null;
}

export async function findReminderById(reminderId, elderId, client = pool) {
  const result = await client.query(
    `SELECT *
     FROM reminder
     WHERE reminder_id = $1
       AND user_id = $2`,
    [reminderId, elderId]
  );

  return result.rows[0] || null;
}

export async function findReminderForUpdate(client, reminderId, elderId) {
  const result = await client.query(
    `SELECT *
     FROM reminder
     WHERE reminder_id = $1
       AND user_id = $2
     FOR UPDATE`,
    [reminderId, elderId]
  );

  return result.rows[0] || null;
}

export async function findDoseActorName(actorId, role, client) {
  if (role !== 'family' && role !== 'elder') {
    return null;
  }

  const result = await client.query(
    role === 'family'
      ? `SELECT name
         FROM caregiver
         WHERE caregiver_id = $1`
      : `SELECT name
         FROM elder_user
         WHERE user_id = $1`,
    [actorId]
  );

  return result.rows[0]?.name || null;
}

export async function createReminder(data, client = pool) {
  const result = await client.query(
    `INSERT INTO reminder (
       user_id,
       created_by_caregiver_id,
       type,
       title,
       dosage,
       instructions,
       scheduled_time,
       repeat_pattern,
       start_date,
       duration_days,
       remaining_pills,
       status
     )
     VALUES (
       $1, $2, $3, $4, $5, $6, $7::time, $8,
       COALESCE($9::date, CURRENT_DATE), $10, $11, 'pending'
     )
     RETURNING *`,
    [
      data.elderId,
      data.caregiverId,
      data.type,
      data.title,
      data.dosage ?? null,
      data.instructions ?? null,
      data.scheduledTime,
      data.repeatPattern ?? 'daily',
      data.startDate ?? null,
      data.durationDays ?? null,
      data.remainingPills ?? null,
    ]
  );

  return result.rows[0];
}

export async function updateReminder(reminderId, elderId, fields, client = pool) {
  const allowedFields = {
    title: 'title',
    dosage: 'dosage',
    instructions: 'instructions',
    scheduledTime: 'scheduled_time',
    repeatPattern: 'repeat_pattern',
    durationDays: 'duration_days',
  };

  const entries = Object.entries(fields).filter(
    ([key, value]) => allowedFields[key] && value !== undefined
  );

  if (entries.length === 0) {
    return findReminderById(reminderId, elderId, client);
  }

  const values = entries.map(([, value]) => value);

  const assignments = entries.map(([key], index) => `${allowedFields[key]} = $${index + 3}`);

  const result = await client.query(
    `UPDATE reminder
     SET ${assignments.join(', ')}
     WHERE reminder_id = $1
       AND user_id = $2
     RETURNING *`,
    [reminderId, elderId, ...values]
  );

  return result.rows[0] || null;
}

export async function deleteReminder(reminderId, elderId, client = pool) {
  const result = await client.query(
    `DELETE FROM reminder
     WHERE reminder_id = $1
       AND user_id = $2
     RETURNING reminder_id, user_id`,
    [reminderId, elderId]
  );

  return result.rows[0] || null;
}

export async function updateDoseStatus(reminderId, elderId, data, client) {
  const result = await client.query(
    `UPDATE reminder
     SET status = $1::varchar,
         remaining_pills = $2,
         completed_at = CASE WHEN $1::varchar = 'completed' THEN NOW() ELSE NULL END,
         logged_by = CASE WHEN $1::varchar = 'completed' THEN $3::varchar ELSE NULL END,
         logged_by_name = CASE WHEN $1::varchar = 'completed' THEN $4::varchar ELSE NULL END
     WHERE reminder_id = $5
       AND user_id = $6
     RETURNING *`,
    [data.status, data.remainingPills, data.loggedBy, data.loggedByName, reminderId, elderId]
  );

  return result.rows[0] || null;
}

export async function createLowStockNotification(reminder, client) {
  await client.query(
    `INSERT INTO notification (
       user_id,
       type,
       content,
       target_screen,
       reference_id
     )
     VALUES ($1, 'stock', $2, 'medications', $3)`,
    [
      reminder.user_id,
      `Low medication stock: ${reminder.title}. Remaining pills: ${reminder.remaining_pills}`,
      reminder.reminder_id,
    ]
  );
}

export async function setRemainingPills(reminderId, elderId, remainingPills, client = pool) {
  const result = await client.query(
    `UPDATE reminder
     SET remaining_pills = $1
     WHERE reminder_id = $2
       AND user_id = $3
       AND type = 'med'
     RETURNING *`,
    [remainingPills, reminderId, elderId]
  );

  return result.rows[0] || null;
}

export async function findMedicationRecipients(elderId, client = pool) {
  const result = await client.query(
    `SELECT caregiver_id
     FROM elder_caregiver_link
     WHERE user_id = $1
       AND consent_status = 'approved'
       AND share_meds = true
       AND caregiver_med_notifs = true`,
    [elderId]
  );

  return result.rows;
}
