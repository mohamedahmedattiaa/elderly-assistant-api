import express from 'express';
import { query, withTransaction } from '../infra/db.js';
import { AppError } from '../middleware/error-handler.js';
import { requireAuth } from '../middleware/auth.js';
import {
  blockAdmin,
  requireRole,
  requireConsent,
  requireMobileClientAuthorization,
} from '../middleware/rbac.js';
import { createNoopSocketGateway } from '../infra/socket.js';
import { EVENTS } from '../infra/events.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HOSPITAL_NAME_CONSTRAINT = 'saved_hospital_user_id_name_key';

const invalidData = () =>
  new AppError(
    400,
    'INVALID_HOSPITAL_DATA',
    'بيانات المستشفى غير صحيحة',
    'Hospital data is invalid'
  );

const hospitalAlreadyExists = () =>
  new AppError(
    409,
    'HOSPITAL_ALREADY_EXISTS',
    'المستشفى مضافة بالفعل',
    'This hospital is already saved'
  );

function handleHospitalError(error, next) {
  if (error.code === '23505' && error.constraint === HOSPITAL_NAME_CONSTRAINT) {
    return next(hospitalAlreadyExists());
  }

  return next(error);
}

function validateElderId(req, _res, next) {
  const elderId = req.params.elderId;

  if (!elderId || !UUID_REGEX.test(elderId)) {
    return next(new AppError(400, 'INVALID_ELDER_ID', 'معرّف المسن غير صحيح', 'Invalid elder ID'));
  }

  next();
}

function setElderFromBody(req, _res, next) {
  req.params.elderId = req.body?.user_id ?? req.body?.elder_id;
  next();
}

function setElderFromQuery(req, _res, next) {
  req.params.elderId = req.query.elder_id ?? req.query.user_id;
  next();
}

function parseCoordinate(value, min, max, fieldName) {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number(value);

  if (value === '' || !Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new AppError(
      400,
      'INVALID_COORDINATES',
      'الإحداثيات غير صحيحة',
      `${fieldName} is invalid`
    );
  }

  return parsed;
}

// Load hospital ownership from the database.
// Never trust an elder ID supplied by the client for this resource.
async function loadHospital(req, _res, next) {
  try {
    const { hospitalId } = req.params;

    if (!UUID_REGEX.test(hospitalId)) {
      throw new AppError(400, 'INVALID_ID', 'معرّف المستشفى غير صحيح', 'Invalid hospital ID');
    }

    const result = await query(
      `SELECT hospital_id, user_id
       FROM saved_hospital
       WHERE hospital_id = $1`,
      [hospitalId]
    );

    if (!result.rowCount) {
      throw new AppError(404, 'HOSPITAL_NOT_FOUND', 'المستشفى غير موجود', 'Hospital not found');
    }

    req.hospital = result.rows[0];
    req.params.elderId = req.hospital.user_id;

    next();
  } catch (error) {
    next(error);
  }
}

export function validateHospitalData(data, { partial = false } = {}) {
  const { name, address, phone, latitude, longitude, is_24h_emergency, notes, specialties } = data;

  if (
    (!partial &&
      (typeof name !== 'string' ||
        !name.trim() ||
        typeof address !== 'string' ||
        !address.trim() ||
        typeof phone !== 'string' ||
        !phone.trim())) ||
    (name !== undefined &&
      (typeof name !== 'string' || !name.trim() || name.trim().length > 150)) ||
    (address !== undefined &&
      (typeof address !== 'string' || !address.trim() || address.trim().length > 255)) ||
    (phone !== undefined &&
      (typeof phone !== 'string' || !phone.trim() || phone.trim().length > 30)) ||
    ((latitude !== undefined || !partial) &&
      (typeof latitude !== 'number' ||
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90)) ||
    ((longitude !== undefined || !partial) &&
      (typeof longitude !== 'number' ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180)) ||
    (is_24h_emergency !== undefined && typeof is_24h_emergency !== 'boolean') ||
    (notes !== undefined && notes !== null && typeof notes !== 'string') ||
    (specialties !== undefined &&
      (!Array.isArray(specialties) ||
        !specialties.every(
          (item) => typeof item === 'string' && item.trim().length > 0 && item.trim().length <= 80
        )))
  ) {
    throw invalidData();
  }

  if (Array.isArray(specialties)) {
    const seen = new Set();
    data.specialties = specialties
      .map((item) => item.trim())
      .filter((item) => {
        const key = item.toLowerCase();
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
  }

  if (partial && Object.keys(data).length === 0) {
    throw invalidData();
  }

  if (!partial && specialties === undefined) {
    data.specialties = [];
  }
}

async function emitHospitalSync(socket, elderId) {
  const payload = { elder_id: elderId };

  try {
    socket.toElder(elderId, EVENTS.SAVED_HOSPITALS_SYNCED, payload);

    const links = await query(
      `SELECT caregiver_id
       FROM elder_caregiver_link
       WHERE user_id = $1
         AND consent_status = 'approved'`,
      [elderId]
    );

    for (const link of links.rows) {
      socket.toCaregiver(link.caregiver_id, EVENTS.SAVED_HOSPITALS_SYNCED, payload);
    }
  } catch (error) {
    console.error('[HOSPITAL SYNC] Notification failed:', error.message);
  }
}

export function createHospitalsRouter({ socket = createNoopSocketGateway() } = {}) {
  const hospitalsRouter = express.Router();

  hospitalsRouter.use(requireAuth, blockAdmin);

  // GET /saved
  // Supports elder_id or user_id, plus optional search filters.
  hospitalsRouter.get(
    '/saved',
    requireRole('elder', 'family'),
    setElderFromQuery,
    validateElderId,
    requireConsent('read_only'),
    async (req, res, next) => {
      try {
        const elderId = req.params.elderId;
        const { specialty, q } = req.query;

        const latitude = parseCoordinate(req.query.lat, -90, 90, 'lat');

        const longitude = parseCoordinate(req.query.lng, -180, 180, 'lng');

        if (
          (latitude === undefined && longitude !== undefined) ||
          (latitude !== undefined && longitude === undefined)
        ) {
          throw new AppError(
            400,
            'INVALID_COORDINATES',
            'يجب إرسال lat و lng معًا',
            'Both lat and lng must be provided together'
          );
        }

        if (specialty !== undefined && (typeof specialty !== 'string' || !specialty.trim())) {
          throw invalidData();
        }

        if (q !== undefined && (typeof q !== 'string' || q.trim().length > 150)) {
          throw invalidData();
        }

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
          values
        );

        return res.json({
          saved_hospitals: result.rows,
        });
      } catch (error) {
        next(error);
      }
    }
  );

  // POST /
  // Add a saved hospital: family caregiver only.
  hospitalsRouter.post(
    '/',
    requireRole('family'),
    requireMobileClientAuthorization,
    setElderFromBody,
    validateElderId,
    requireConsent('read_only'),
    async (req, res, next) => {
      try {
        const data = { ...req.body };
        validateHospitalData(data);

        const elderId = req.params.elderId;
        const caregiverId = req.user.user_id;

        const {
          name,
          address,
          phone,
          latitude,
          longitude,
          is_24h_emergency = false,
          notes = null,
          specialties = [],
        } = data;

        const result = await withTransaction(async (client) => {
          const hospital = await query(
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
            [
              elderId,
              caregiverId,
              name.trim(),
              address.trim(),
              phone.trim(),
              latitude,
              longitude,
              is_24h_emergency,
              notes,
            ],
            client
          );

          const savedHospital = hospital.rows[0];

          for (const specialtyName of specialties) {
            await query(
              `INSERT INTO hospital_specialty (
                 hospital_id,
                 specialty_name
               )
               VALUES ($1, $2)
               ON CONFLICT (hospital_id, specialty_name) DO NOTHING`,
              [savedHospital.hospital_id, specialtyName.trim()],
              client
            );
          }

          return {
            ...savedHospital,
            specialties: specialties.map((item) => item.trim()),
          };
        });

        await emitHospitalSync(socket, elderId);

        return res.status(201).json({
          message: 'Hospital added successfully',
          hospital: result,
        });
      } catch (error) {
        handleHospitalError(error, next);
      }
    }
  );

  // DELETE /:hospitalId
  hospitalsRouter.delete(
    '/:hospitalId',
    requireRole('family'),
    requireMobileClientAuthorization,
    loadHospital,
    requireConsent('read_only'),
    async (req, res, next) => {
      try {
        const elderId = req.hospital.user_id;

        const deleted = await withTransaction(async (client) => {
          const result = await query(
            `DELETE FROM saved_hospital
             WHERE hospital_id = $1
               AND user_id = $2
             RETURNING hospital_id, name`,
            [req.params.hospitalId, elderId],
            client
          );

          if (!result.rowCount) {
            throw new AppError(
              404,
              'HOSPITAL_NOT_FOUND',
              'المستشفى غير موجود',
              'Hospital not found'
            );
          }

          return result.rows[0];
        });

        await emitHospitalSync(socket, elderId);

        return res.json({
          message: 'Hospital deleted successfully',
          hospital: deleted,
        });
      } catch (error) {
        next(error);
      }
    }
  );

  // PUT /:hospitalId
  hospitalsRouter.put(
    '/:hospitalId',
    requireRole('family'),
    requireMobileClientAuthorization,
    loadHospital,
    requireConsent('read_only'),
    async (req, res, next) => {
      try {
        const data = { ...req.body };
        validateHospitalData(data, { partial: true });

        const elderId = req.hospital.user_id;
        const hospitalId = req.params.hospitalId;

        const updated = await withTransaction(async (client) => {
          const fields = [];
          const values = [];

          const allowed = {
            name: data.name,
            address: data.address,
            phone: data.phone,
            latitude: data.latitude,
            longitude: data.longitude,
            is_24h_emergency: data.is_24h_emergency,
            notes: data.notes,
          };

          for (const [column, value] of Object.entries(allowed)) {
            if (value !== undefined) {
              values.push(
                typeof value === 'string' && ['name', 'address', 'phone'].includes(column)
                  ? value.trim()
                  : value
              );

              fields.push(`${column} = $${values.length}`);
            }
          }

          let updatedHospital;

          if (fields.length) {
            values.push(hospitalId, elderId);

            const result = await query(
              `UPDATE saved_hospital
               SET ${fields.join(', ')}
               WHERE hospital_id = $${values.length - 1}
                 AND user_id = $${values.length}
               RETURNING *`,
              values,
              client
            );

            updatedHospital = result.rows[0];
          } else {
            const result = await query(
              `SELECT *
               FROM saved_hospital
               WHERE hospital_id = $1
                 AND user_id = $2`,
              [hospitalId, elderId],
              client
            );

            updatedHospital = result.rows[0];
          }

          if (!updatedHospital) {
            throw new AppError(
              404,
              'HOSPITAL_NOT_FOUND',
              'المستشفى غير موجود',
              'Hospital not found'
            );
          }

          if (data.specialties !== undefined) {
            await query(
              'DELETE FROM hospital_specialty WHERE hospital_id = $1',
              [hospitalId],
              client
            );

            for (const specialtyName of data.specialties) {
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
          }

          const specialtyResult = await query(
            `SELECT specialty_name
             FROM hospital_specialty
             WHERE hospital_id = $1
             ORDER BY specialty_name`,
            [hospitalId],
            client
          );

          return {
            ...updatedHospital,
            specialties: specialtyResult.rows.map((row) => row.specialty_name),
          };
        });

        await emitHospitalSync(socket, elderId);

        return res.json({
          message: 'Hospital updated successfully',
          hospital: updated,
        });
      } catch (error) {
        handleHospitalError(error, next);
      }
    }
  );

  return hospitalsRouter;
}

export default createHospitalsRouter;
