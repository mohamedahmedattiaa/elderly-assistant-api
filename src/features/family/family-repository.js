import { pool } from '../../infra/db.js';

export async function findElderByPairingCode(pairingCode, client = pool) {
  const { rows } = await client.query(
    `SELECT user_id, name, phone, pairing_code
     FROM elder_user
     WHERE pairing_code = $1`,
    [pairingCode]
  );
  return rows[0] || null;
}

export async function findElderByPhone(phone, client = pool) {
  const { rows } = await client.query(
    `SELECT user_id, name, phone, pairing_code
     FROM elder_user
     WHERE phone = $1`,
    [phone]
  );
  return rows[0] || null;
}

export async function findCaregiverById(caregiverId, client = pool) {
  const { rows } = await client.query(
    `SELECT caregiver_id, name, phone, email
     FROM caregiver
     WHERE caregiver_id = $1`,
    [caregiverId]
  );
  return rows[0] || null;
}

export async function findExistingLink(elderId, caregiverId, client = pool) {
  const { rows } = await client.query(
    `SELECT link_id, user_id, caregiver_id, relation_to_elder, consent_status, requested_at
     FROM elder_caregiver_link
     WHERE user_id = $1 AND caregiver_id = $2`,
    [elderId, caregiverId]
  );
  return rows[0] || null;
}

export async function createPendingLink({ elderId, caregiverId, relation }, client = pool) {
  const { rows } = await client.query(
    `INSERT INTO elder_caregiver_link (user_id, caregiver_id, relation_to_elder, consent_status)
     VALUES ($1, $2, $3, 'pending')
     ON CONFLICT (user_id, caregiver_id) DO UPDATE
       SET relation_to_elder = EXCLUDED.relation_to_elder,
           consent_status = 'pending',
           requested_at = now(),
           consented_at = NULL
     RETURNING link_id, user_id, caregiver_id, relation_to_elder, consent_status, requested_at`,
    [elderId, caregiverId, relation]
  );
  return rows[0];
}

export async function lockPendingLink(client, requestId, elderId) {
  const { rows } = await client.query(
    `SELECT link_id, user_id, caregiver_id, relation_to_elder, consent_status
     FROM elder_caregiver_link
     WHERE link_id = $1 AND user_id = $2 AND consent_status = 'pending'
     FOR UPDATE`,
    [requestId, elderId]
  );
  return rows[0] || null;
}

export async function updateLinkStatus(client, linkId, status) {
  const { rows } = await client.query(
    `UPDATE elder_caregiver_link
     SET consent_status = $2,
         consented_at = CASE WHEN $2 = 'approved' THEN now() ELSE consented_at END,
         share_meds = CASE WHEN $2 = 'approved' THEN true ELSE share_meds END,
         share_sos = CASE WHEN $2 = 'approved' THEN true ELSE share_sos END,
         caregiver_med_notifs = CASE WHEN $2 = 'approved' THEN true ELSE caregiver_med_notifs END,
         caregiver_daily_summary = CASE WHEN $2 = 'approved' THEN true ELSE caregiver_daily_summary END
     WHERE link_id = $1
     RETURNING link_id, user_id, caregiver_id, relation_to_elder, consent_status,
               share_meds, share_sos, share_location, caregiver_med_notifs, caregiver_daily_summary,
               consented_at`,
    [linkId, status]
  );
  return rows[0];
}

export async function ensureEmergencyContact(
  client,
  { elderId, caregiverId, name, relation, phone }
) {
  const existing = await client.query(
    `SELECT contact_id, priority_order
     FROM emergency_contact
     WHERE user_id = $1 AND caregiver_id = $2`,
    [elderId, caregiverId]
  );
  if (existing.rows[0]) {
    return existing.rows[0];
  }

  const usedRes = await client.query(
    `SELECT priority_order
     FROM emergency_contact
     WHERE user_id = $1
     FOR UPDATE`,
    [elderId]
  );
  const used = new Set(usedRes.rows.map((r) => Number(r.priority_order)));
  const nextPriority = [1, 2, 3].find((slot) => !used.has(slot));
  if (!nextPriority) {
    return null;
  }

  const inserted = await client.query(
    `INSERT INTO emergency_contact (
       user_id, caregiver_id, priority_order, name, relation, phone, is_emergency_contact
     ) VALUES ($1, $2, $3, $4, $5, $6, true)
     RETURNING contact_id, user_id, caregiver_id, priority_order, name, relation, phone`,
    [elderId, caregiverId, nextPriority, name, relation, phone]
  );
  return inserted.rows[0];
}

export async function listLinkedElders(caregiverId, client = pool) {
  const { rows } = await client.query(
    `SELECT
       e.user_id AS elder_id,
       e.name,
       e.age,
       e.home_address,
       e.phone,
       e.pairing_code,
       l.relation_to_elder AS relation,
       l.consent_status,
       COALESCE(
         array_agg(c.condition_name ORDER BY c.condition_name)
         FILTER (WHERE c.condition_name IS NOT NULL),
         '{}'
       ) AS conditions
     FROM elder_caregiver_link l
     JOIN elder_user e ON e.user_id = l.user_id
     LEFT JOIN elder_chronic_condition c ON c.user_id = e.user_id
     WHERE l.caregiver_id = $1 AND l.consent_status = 'approved'
     GROUP BY e.user_id, l.link_id
     ORDER BY l.consented_at DESC NULLS LAST`,
    [caregiverId]
  );
  return rows;
}

export async function getPermissions({ elderId, caregiverId }, client = pool) {
  const { rows } = await client.query(
    `SELECT link_id, user_id AS elder_id, caregiver_id, consent_status,
            share_meds, share_sos, share_location,
            caregiver_med_notifs, caregiver_daily_summary
     FROM elder_caregiver_link
     WHERE user_id = $1
       AND ($2::uuid IS NULL OR caregiver_id = $2)
       AND consent_status = 'approved'
     ORDER BY consented_at ASC NULLS LAST
     LIMIT 1`,
    [elderId, caregiverId || null]
  );
  return rows[0] || null;
}

export async function updatePermissions(
  {
    elderId,
    caregiverId,
    share_meds,
    share_sos,
    share_location,
    caregiver_med_notifs,
    caregiver_daily_summary,
  },
  client = pool
) {
  const { rows } = await client.query(
    `UPDATE elder_caregiver_link
     SET share_meds = COALESCE($3, share_meds),
         share_sos = COALESCE($4, share_sos),
         share_location = COALESCE($5, share_location),
         caregiver_med_notifs = COALESCE($6, caregiver_med_notifs),
         caregiver_daily_summary = COALESCE($7, caregiver_daily_summary)
     WHERE user_id = $1
       AND caregiver_id = $2
       AND consent_status = 'approved'
     RETURNING link_id, user_id AS elder_id, caregiver_id,
               share_meds, share_sos, share_location,
               caregiver_med_notifs, caregiver_daily_summary`,
    [
      elderId,
      caregiverId,
      share_meds ?? null,
      share_sos ?? null,
      share_location ?? null,
      caregiver_med_notifs ?? null,
      caregiver_daily_summary ?? null,
    ]
  );
  return rows[0] || null;
}
