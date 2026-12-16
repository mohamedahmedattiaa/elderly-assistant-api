import { pool } from '../../infra/db.js';

export async function lockElderRow(client, elderId) {
  const { rows } = await client.query(
    `SELECT user_id, name, phone, home_address
     FROM elder_user
     WHERE user_id = $1
     FOR UPDATE`,
    [elderId]
  );
  return rows[0] || null;
}

export async function findActiveEventForElder(elderId, client = pool) {
  const { rows } = await client.query(
    `SELECT event_id, user_id, acknowledged_by_caregiver_id, trigger_source,
            latitude, longitude, address, status, responded_by_name,
            triggered_at, acknowledged_at, resolved_at
     FROM emergency_event
     WHERE user_id = $1
       AND status IN ('active', 'acknowledged')
     ORDER BY triggered_at DESC
     LIMIT 1`,
    [elderId]
  );
  return rows[0] || null;
}

export async function findActiveEventForCaregiver(caregiverId, elderId = null, client = pool) {
  const { rows } = await client.query(
    `SELECT e.event_id, e.user_id, e.acknowledged_by_caregiver_id, e.trigger_source,
            e.latitude, e.longitude, e.address, e.status, e.responded_by_name,
            e.triggered_at, e.acknowledged_at, e.resolved_at
     FROM emergency_event e
     JOIN elder_caregiver_link l
       ON l.user_id = e.user_id
      AND l.caregiver_id = $1
      AND l.consent_status = 'approved'
      AND l.share_sos = true
     WHERE e.status IN ('active', 'acknowledged')
       AND ($2::uuid IS NULL OR e.user_id = $2)
     ORDER BY e.triggered_at DESC
     LIMIT 1`,
    [caregiverId, elderId || null]
  );
  return rows[0] || null;
}

export async function findEventById(eventId, client = pool) {
  const { rows } = await client.query(
    `SELECT event_id, user_id, acknowledged_by_caregiver_id, trigger_source,
            latitude, longitude, address, status, responded_by_name,
            triggered_at, acknowledged_at, resolved_at
     FROM emergency_event
     WHERE event_id = $1`,
    [eventId]
  );
  return rows[0] || null;
}

export async function lockEventById(client, eventId) {
  const { rows } = await client.query(
    `SELECT event_id, user_id, acknowledged_by_caregiver_id, trigger_source,
            latitude, longitude, address, status, responded_by_name,
            triggered_at, acknowledged_at, resolved_at
     FROM emergency_event
     WHERE event_id = $1
     FOR UPDATE`,
    [eventId]
  );
  return rows[0] || null;
}

export async function createEmergencyEvent(
  client,
  { userId, triggerSource, latitude = null, longitude = null, address = null, triggeredAt = null }
) {
  const { rows } = await client.query(
    `INSERT INTO emergency_event (
       user_id, trigger_source, latitude, longitude, address, status, triggered_at
     ) VALUES ($1, $2, $3, $4, $5, 'active', COALESCE($6::timestamptz, now()))
     RETURNING event_id, user_id, acknowledged_by_caregiver_id, trigger_source,
               latitude, longitude, address, status, responded_by_name,
               triggered_at, acknowledged_at, resolved_at`,
    [userId, triggerSource, latitude, longitude, address, triggeredAt]
  );
  return rows[0];
}

export async function logSosLocation(client, { userId, latitude, longitude }) {
  await client.query(
    `INSERT INTO location_log (user_id, latitude, longitude, context)
     VALUES ($1, $2, $3, 'sos')`,
    [userId, latitude, longitude]
  );
}

export async function updateEmergencyEventStatus(
  client,
  {
    eventId,
    status,
    acknowledgedByCaregiverId = null,
    respondedByName = null,
    acknowledgedAt = null,
    resolvedAt = null,
  }
) {
  const { rows } = await client.query(
    `UPDATE emergency_event
     SET status = $2,
         acknowledged_by_caregiver_id = COALESCE($3, acknowledged_by_caregiver_id),
         responded_by_name = COALESCE($4, responded_by_name),
         acknowledged_at = CASE
           WHEN $2 = 'acknowledged' THEN COALESCE($5::timestamptz, now())
           ELSE acknowledged_at
         END,
         resolved_at = CASE
           WHEN $2 IN ('resolved', 'cancelled_by_elder') THEN COALESCE($6::timestamptz, now())
           ELSE resolved_at
         END
     WHERE event_id = $1
     RETURNING event_id, user_id, acknowledged_by_caregiver_id, trigger_source,
               latitude, longitude, address, status, responded_by_name,
               triggered_at, acknowledged_at, resolved_at`,
    [eventId, status, acknowledgedByCaregiverId, respondedByName, acknowledgedAt, resolvedAt]
  );
  return rows[0] || null;
}

export async function insertEmergencyAction(
  client,
  { eventId, contactId, priorityStep, actionType = 'socket', status = 'sent' }
) {
  const { rows } = await client.query(
    `INSERT INTO emergency_action (event_id, contact_id, priority_step, action_type, status)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING action_id, event_id, contact_id, priority_step, action_type, status, attempted_at`,
    [eventId, contactId, priorityStep, actionType, status]
  );
  return rows[0];
}

export async function markStepActionsNoAnswer(client, { eventId, priorityStep }) {
  await client.query(
    `UPDATE emergency_action
     SET status = 'no_answer'
     WHERE event_id = $1
       AND priority_step = $2
       AND status = 'sent'`,
    [eventId, priorityStep]
  );
}

export async function markLatestActionAck(client, { eventId, caregiverId }) {
  await client.query(
    `UPDATE emergency_action ea
     SET status = 'ack'
     FROM emergency_contact ec
     WHERE ea.contact_id = ec.contact_id
       AND ea.event_id = $1
       AND ec.caregiver_id = $2
       AND ea.status = 'sent'`,
    [eventId, caregiverId]
  );
}

export async function listActionsForEvent(eventId, client = pool) {
  const { rows } = await client.query(
    `SELECT ea.action_id, ea.event_id, ea.contact_id, ea.priority_step,
            ea.action_type, ea.status, ea.attempted_at,
            ec.name AS contact_name, ec.relation AS contact_relation,
            ec.phone AS contact_phone, ec.caregiver_id
     FROM emergency_action ea
     JOIN emergency_contact ec ON ec.contact_id = ea.contact_id
     WHERE ea.event_id = $1
     ORDER BY ea.attempted_at ASC, ea.priority_step ASC`,
    [eventId]
  );
  return rows;
}

export async function insertSosNotification(client, { userId, caregiverId, content, referenceId }) {
  await client.query(
    `INSERT INTO notification (
       user_id, caregiver_id, type, content, target_screen, reference_id, delivered_at, status
     ) VALUES ($1, $2, 'sos', $3, 'incoming_sos', $4, now(), 'unread')`,
    [userId, caregiverId || null, content, referenceId]
  );
}

export async function findApprovedCaregiverIdsForSos(elderId, client = pool) {
  const { rows } = await client.query(
    `SELECT caregiver_id
     FROM elder_caregiver_link
     WHERE user_id = $1
       AND consent_status = 'approved'
       AND share_sos = true`,
    [elderId]
  );
  return rows.map((r) => r.caregiver_id);
}

export async function hasApprovedSosConsent(elderId, caregiverId, client = pool) {
  const { rows } = await client.query(
    `SELECT 1
     FROM elder_caregiver_link
     WHERE user_id = $1
       AND caregiver_id = $2
       AND consent_status = 'approved'
       AND share_sos = true`,
    [elderId, caregiverId]
  );
  return Boolean(rows[0]);
}

export async function findCaregiverNameById(caregiverId, client = pool) {
  const { rows } = await client.query('SELECT name FROM caregiver WHERE caregiver_id = $1', [
    caregiverId,
  ]);
  return rows[0]?.name || null;
}

export async function listActiveEventsForRecovery(client = pool) {
  const { rows } = await client.query(
    `SELECT e.event_id, e.user_id, e.triggered_at,
            la.priority_step AS last_step,
            la.status AS last_action_status,
            la.attempted_at AS last_attempted_at
     FROM emergency_event e
     LEFT JOIN LATERAL (
       SELECT priority_step, status, attempted_at
       FROM emergency_action
       WHERE event_id = e.event_id
       ORDER BY attempted_at DESC, priority_step DESC
       LIMIT 1
     ) la ON true
     WHERE e.status = 'active'`
  );
  return rows;
}

export async function listEmergencyContacts(elderId, client = pool) {
  const { rows } = await client.query(
    `SELECT contact_id, user_id, caregiver_id, priority_order,
            name, relation, phone, is_emergency_contact
     FROM emergency_contact
     WHERE user_id = $1
     ORDER BY priority_order ASC`,
    [elderId]
  );
  return rows;
}

export async function listActiveEmergencyContacts(elderId, client = pool) {
  const { rows } = await client.query(
    `SELECT contact_id, user_id, caregiver_id, priority_order,
            name, relation, phone, is_emergency_contact
     FROM emergency_contact
     WHERE user_id = $1
       AND is_emergency_contact = true
     ORDER BY priority_order ASC`,
    [elderId]
  );
  return rows;
}

export async function lockEmergencyContacts(client, elderId) {
  const { rows } = await client.query(
    `SELECT contact_id, user_id, caregiver_id, priority_order,
            name, relation, phone, is_emergency_contact
     FROM emergency_contact
     WHERE user_id = $1
     ORDER BY priority_order ASC
     FOR UPDATE`,
    [elderId]
  );
  return rows;
}

export async function createEmergencyContact(
  client,
  { elderId, caregiverId = null, priorityOrder, name, relation, phone, isEmergencyContact = true }
) {
  const { rows } = await client.query(
    `INSERT INTO emergency_contact (
       user_id, caregiver_id, priority_order, name, relation, phone, is_emergency_contact
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING contact_id, user_id, caregiver_id, priority_order,
               name, relation, phone, is_emergency_contact`,
    [elderId, caregiverId, priorityOrder, name, relation, phone, isEmergencyContact]
  );
  return rows[0];
}

export async function deleteEmergencyContact(client, { elderId, contactId }) {
  const { rows } = await client.query(
    `DELETE FROM emergency_contact
     WHERE user_id = $1 AND contact_id = $2
     RETURNING contact_id, user_id, priority_order, name`,
    [elderId, contactId]
  );
  return rows[0] || null;
}

export async function reorderEmergencyContacts(client, { elderId, orderedContactIds }) {
  await client.query('SET CONSTRAINTS emergency_contact_user_id_priority_order_key DEFERRED');

  for (let i = 0; i < orderedContactIds.length; i += 1) {
    await client.query(
      `UPDATE emergency_contact
       SET priority_order = $3
       WHERE user_id = $1 AND contact_id = $2`,
      [elderId, orderedContactIds[i], i + 1]
    );
  }

  return listEmergencyContacts(elderId, client);
}
