import { pool } from '../../infra/db.js';

export async function findElderByPhone(phone, client = pool) {
  const { rows } = await client.query(
    `SELECT user_id, name, phone, email, home_address, pairing_code, password_hash, is_verified
     FROM elder_user
     WHERE phone = $1`,
    [phone]
  );
  if (!rows[0]) return null;
  return { ...rows[0], role: 'elder' };
}

export async function findCaregiverByPhone(phone, client = pool) {
  const { rows } = await client.query(
    `SELECT c.caregiver_id AS user_id, c.name, c.phone, c.email, c.is_verified, ca.password_hash
     FROM caregiver c
     JOIN caregiver_account ca ON ca.caregiver_id = c.caregiver_id
     WHERE c.phone = $1`,
    [phone]
  );
  if (!rows[0]) return null;
  return {
    ...rows[0],
    role: 'family',
    home_address: null,
    pairing_code: null,
  };
}

export async function findByPhone(phone, role = null, client = pool) {
  if (role === 'elder') {
    return findElderByPhone(phone, client);
  }
  if (role === 'family') {
    return findCaregiverByPhone(phone, client);
  }
  const elder = await findElderByPhone(phone, client);
  if (elder) return elder;
  return findCaregiverByPhone(phone, client);
}

export async function findById(userId, role, client = pool) {
  if (role === 'elder') {
    const { rows } = await client.query(
      `SELECT user_id, name, phone, email, home_address, pairing_code, is_verified
       FROM elder_user
       WHERE user_id = $1`,
      [userId]
    );
    return rows[0] ? { ...rows[0], role: 'elder' } : null;
  }

  if (role === 'family') {
    const { rows } = await client.query(
      `SELECT caregiver_id AS user_id, name, phone, email, is_verified
       FROM caregiver
       WHERE caregiver_id = $1`,
      [userId]
    );
    if (!rows[0]) return null;
    return {
      ...rows[0],
      role: 'family',
      home_address: null,
      pairing_code: null,
    };
  }

  return null;
}

export async function createElder({ name, phone, passwordHash, pairingCode }, client = pool) {
  const { rows } = await client.query(
    `INSERT INTO elder_user (name, phone, password_hash, pairing_code, is_verified)
     VALUES ($1, $2, $3, $4, false)
     RETURNING user_id, name, phone, home_address, pairing_code, is_verified`,
    [name, phone, passwordHash, pairingCode]
  );
  return { ...rows[0], role: 'elder' };
}

export async function createCaregiverWithAccount({ name, phone, passwordHash }, client = pool) {
  const { rows } = await client.query(
    `INSERT INTO caregiver (name, phone, is_verified)
     VALUES ($1, $2, false)
     RETURNING caregiver_id AS user_id, name, phone, is_verified`,
    [name, phone]
  );
  const caregiver = rows[0];

  await client.query(
    `INSERT INTO caregiver_account (caregiver_id, password_hash)
     VALUES ($1, $2)`,
    [caregiver.user_id, passwordHash]
  );

  return {
    ...caregiver,
    role: 'family',
    home_address: null,
    pairing_code: null,
  };
}

export async function markVerified(userId, role, client = pool) {
  if (role === 'elder') {
    await client.query('UPDATE elder_user SET is_verified = true WHERE user_id = $1', [userId]);
    return;
  }
  if (role === 'family') {
    await client.query('UPDATE caregiver SET is_verified = true WHERE caregiver_id = $1', [userId]);
  }
}

export async function updatePasswordHash(userId, role, passwordHash, client = pool) {
  if (role === 'elder') {
    await client.query('UPDATE elder_user SET password_hash = $2 WHERE user_id = $1', [
      userId,
      passwordHash,
    ]);
    return;
  }
  if (role === 'family') {
    await client.query('UPDATE caregiver_account SET password_hash = $2 WHERE caregiver_id = $1', [
      userId,
      passwordHash,
    ]);
  }
}

export async function touchCaregiverLastLogin(caregiverId, client = pool) {
  await client.query('UPDATE caregiver_account SET last_login_at = now() WHERE caregiver_id = $1', [
    caregiverId,
  ]);
}
