import { query } from '../../infra/db.js';

export async function findHospitalOwner(hospitalId, client) {
  const result = await query(
    `SELECT hospital_id, user_id
       FROM saved_hospital
       WHERE hospital_id = $1`,
    [hospitalId],
    client
  );

  return result.rows[0] || null;
}

export async function listSavedHospitals(
  elderId,
  { specialty, q, latitude, longitude } = {},
  client
) {
  const values = [elderId];
  const conditions = ['h.user_id = $1'];

  if (specialty !== undefined) {
    values.push(specialty.trim());
    conditions.push(`
            EXISTS (
              SELECT 1
              FROM hospital_specialty filter_hs
              WHERE filter_hs.hospital_id = h.hospital_id
                AND LOWER(filter_hs.specialty_name) = LOWER($${values.length})
            )
          `);
  }

  if (q !== undefined && q.trim()) {
    values.push(`%${q.trim()}%`);
    conditions.push(`
            (
              h.name ILIKE $${values.length}
              OR h.address ILIKE $${values.length}
              OR COALESCE(h.notes, '') ILIKE $${values.length}
            )
          `);
  }

  let distanceSelect = '';
  let orderBy = 'h.name';

  if (latitude !== undefined && longitude !== undefined) {
    values.push(latitude, longitude);

    const latParam = values.length - 1;
    const lngParam = values.length;

    distanceSelect = `,
            (
              6371 * 2 * ASIN(
                SQRT(
                  POWER(SIN(RADIANS(h.latitude - $${latParam}) / 2), 2) +
                  COS(RADIANS($${latParam})) *
                  COS(RADIANS(h.latitude)) *
                  POWER(SIN(RADIANS(h.longitude - $${lngParam}) / 2), 2)
                )
              )
            ) AS distance_km
          `;

    orderBy = 'distance_km ASC, h.name ASC';
  }

  const result = await query(
    `SELECT
             h.hospital_id,
             h.user_id,
             h.name,
             h.address,
             h.phone,
             h.latitude,
             h.longitude,
             h.is_24h_emergency,
             h.notes
             ${distanceSelect},
             COALESCE(
               json_agg(DISTINCT hs.specialty_name)
                 FILTER (WHERE hs.specialty_name IS NOT NULL),
               '[]'
             ) AS specialties
           FROM saved_hospital h
           LEFT JOIN hospital_specialty hs
             ON hs.hospital_id = h.hospital_id
           WHERE ${conditions.join(' AND ')}
           GROUP BY h.hospital_id
           ORDER BY ${orderBy}`,
    values,
    client
  );

  return result.rows;
}

export async function insertHospital(client, values) {
  const result = await query(
    `INSERT INTO saved_hospital (
               user_id,
               created_by_caregiver_id,
               name,
               address,
               phone,
               latitude,
               longitude,
               is_24h_emergency,
               notes
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING *`,
    values,
    client
  );

  return result.rows[0];
}

export async function insertSpecialty(client, hospitalId, specialtyName) {
  await query(
    `INSERT INTO hospital_specialty (
                 hospital_id,
                 specialty_name
               )
               VALUES ($1, $2)
               ON CONFLICT (hospital_id, specialty_name) DO NOTHING`,
    [hospitalId, specialtyName.trim()],
    client
  );
}

export async function deleteHospital(client, hospitalId, elderId) {
  const result = await query(
    `DELETE FROM saved_hospital
             WHERE hospital_id = $1
               AND user_id = $2
             RETURNING hospital_id, name`,
    [hospitalId, elderId],
    client
  );

  return result.rows[0] || null;
}

export async function updateHospitalFields(client, hospitalId, elderId, fields, values) {
  const params = [...values, hospitalId, elderId];

  const result = await query(
    `UPDATE saved_hospital
               SET ${fields.join(', ')}
               WHERE hospital_id = $${params.length - 1}
                 AND user_id = $${params.length}
               RETURNING *`,
    params,
    client
  );

  return result.rows[0] || null;
}

export async function findHospitalForElder(client, hospitalId, elderId) {
  const result = await query(
    `SELECT *
               FROM saved_hospital
               WHERE hospital_id = $1
                 AND user_id = $2`,
    [hospitalId, elderId],
    client
  );

  return result.rows[0] || null;
}

export async function clearSpecialties(client, hospitalId) {
  await query('DELETE FROM hospital_specialty WHERE hospital_id = $1', [hospitalId], client);
}

export async function listSpecialtyNames(client, hospitalId) {
  const result = await query(
    `SELECT specialty_name
             FROM hospital_specialty
             WHERE hospital_id = $1
             ORDER BY specialty_name`,
    [hospitalId],
    client
  );

  return result.rows.map((row) => row.specialty_name);
}

export async function findApprovedCaregiverIds(elderId, client) {
  const result = await query(
    `SELECT caregiver_id
       FROM elder_caregiver_link
       WHERE user_id = $1
         AND consent_status = 'approved'`,
    [elderId],
    client
  );

  return result.rows.map((row) => row.caregiver_id);
}
