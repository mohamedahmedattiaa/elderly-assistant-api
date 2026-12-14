import express from 'express';
import { query, withTransaction } from '../infra/db.js';
import { getIO } from '../infra/socket.js';

const router = express.Router();

router.get('/saved', async (req, res, next) => {
  try {
    const { elder_id } = req.query;

    if (!elder_id) {
      return res.status(400).json({
        error: { code: 'ELDER_ID_REQUIRED' },
      });
    }

    const elder = await query(
      'SELECT user_id FROM elder_user WHERE user_id = $1',
      [elder_id]
    );

    if (!elder.rowCount) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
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
         h.notes,
         COALESCE(
           json_agg(hs.specialty_name)
             FILTER (WHERE hs.specialty_name IS NOT NULL),
           '[]'
         ) AS specialties
       FROM saved_hospital h
       LEFT JOIN hospital_specialty hs
         ON hs.hospital_id = h.hospital_id
       WHERE h.user_id = $1
       GROUP BY h.hospital_id
       ORDER BY h.name`,
      [elder_id]
    );

    return res.json({
      count: result.rowCount,
      hospitals: result.rows,
    });
  } catch (error) {
    next(error);
  }
});

// Add a saved hospital
router.post('/', async (req, res, next) => {
  try {
    const {
      user_id,
      caregiver_id,
      name,
      address,
      phone,
      latitude,
      longitude,
      is_24h_emergency = false,
      notes = null,
      specialties = [],
    } = req.body;

    if (
      !user_id ||
      !caregiver_id ||
      typeof name !== 'string' ||
      !name.trim() ||
      typeof address !== 'string' ||
      !address.trim() ||
      typeof phone !== 'string' ||
      !phone.trim() ||
      typeof latitude !== 'number' ||
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90 ||
      typeof longitude !== 'number' ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180 ||
      typeof is_24h_emergency !== 'boolean' ||
      (notes !== null && typeof notes !== 'string') ||
      !Array.isArray(specialties) ||
      !specialties.every(
        (item) => typeof item === 'string' && item.trim().length > 0
      )
    ) {
      return res.status(400).json({
        error: { code: 'INVALID_HOSPITAL_DATA' },
      });
    }

    const result = await withTransaction(async (client) => {
      const link = await query(
        `SELECT 1
         FROM elder_caregiver_link
         WHERE user_id = $1
           AND caregiver_id = $2
           AND consent_status = 'approved'`,
        [user_id, caregiver_id],
        client
      );

      if (!link.rowCount) {
        const error = new Error('CAREGIVER_NOT_APPROVED');
        error.status = 403;
        throw error;
      }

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
          user_id,
          caregiver_id,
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

      for (const specialty of specialties) {
        await query(
          `INSERT INTO hospital_specialty (hospital_id, specialty_name)
           VALUES ($1, $2)`,
          [savedHospital.hospital_id, specialty.trim()],
          client
        );
      }

      return {
        ...savedHospital,
        specialties: specialties.map((item) => item.trim()),
      };
    });

    getIO().to(`elder:${user_id}`).emit('saved_hospitals_synced', { action: 'created', hospital: result });

    return res.status(201).json({
      message: 'Hospital added successfully',
      hospital: result,
    });
  } catch (error) {
    if (error.status === 403) {
      return res.status(403).json({
        error: { code: 'CAREGIVER_NOT_APPROVED' },
      });
    }

    next(error);
  }
});


// Delete a saved hospital
router.delete('/:hospitalId', async (req, res, next) => {
  try {
    const { hospitalId } = req.params;
    const { user_id, caregiver_id } = req.body;

    if (!user_id || !caregiver_id) {
      return res.status(400).json({
        error: { code: 'INVALID_HOSPITAL_DATA' },
      });
    }

    const deleted = await withTransaction(async (client) => {
      const link = await query(
        `SELECT 1
         FROM elder_caregiver_link
         WHERE user_id = $1
           AND caregiver_id = $2
           AND consent_status = 'approved'`,
        [user_id, caregiver_id],
        client
      );

      if (!link.rowCount) {
        const error = new Error('CAREGIVER_NOT_APPROVED');
        error.status = 403;
        throw error;
      }

      const result = await query(
        `DELETE FROM saved_hospital
         WHERE hospital_id = $1
           AND user_id = $2
         RETURNING hospital_id, name`,
        [hospitalId, user_id],
        client
      );

      if (!result.rowCount) {
        const error = new Error('HOSPITAL_NOT_FOUND');
        error.status = 404;
        throw error;
      }

      return result.rows[0];
    });

    getIO().to(`elder:${user_id}`).emit('saved_hospitals_synced', { action: 'deleted', hospital: deleted });

    return res.json({
      message: 'Hospital deleted successfully',
      hospital: deleted,
    });
  } catch (error) {
    if (error.status === 403 || error.status === 404) {
      return res.status(error.status).json({
        error: { code: error.message },
      });
    }

    next(error);
  }
});



// Update a saved hospital
router.put('/:hospitalId', async (req, res, next) => {
  try {
    const { hospitalId } = req.params;
    const {
      user_id,
      caregiver_id,
      name,
      address,
      phone,
      latitude,
      longitude,
      is_24h_emergency,
      notes,
      specialties,
    } = req.body;

    if (
      !user_id ||
      !caregiver_id ||
      (name !== undefined && (typeof name !== 'string' || !name.trim())) ||
      (address !== undefined && (typeof address !== 'string' || !address.trim())) ||
      (phone !== undefined && (typeof phone !== 'string' || !phone.trim())) ||
      (latitude !== undefined && (
        typeof latitude !== 'number' || !Number.isFinite(latitude) ||
        latitude < -90 || latitude > 90
      )) ||
      (longitude !== undefined && (
        typeof longitude !== 'number' || !Number.isFinite(longitude) ||
        longitude < -180 || longitude > 180
      )) ||
      (is_24h_emergency !== undefined && typeof is_24h_emergency !== 'boolean') ||
      (notes !== undefined && notes !== null && typeof notes !== 'string') ||
      (specialties !== undefined && (
        !Array.isArray(specialties) ||
        !specialties.every(
          (item) => typeof item === 'string' && item.trim().length > 0
        )
      ))
    ) {
      return res.status(400).json({
        error: { code: 'INVALID_HOSPITAL_DATA' },
      });
    }

    const updated = await withTransaction(async (client) => {
      const link = await query(
        `SELECT 1
         FROM elder_caregiver_link
         WHERE user_id = $1
           AND caregiver_id = $2
           AND consent_status = 'approved'`,
        [user_id, caregiver_id],
        client
      );

      if (!link.rowCount) {
        const error = new Error('CAREGIVER_NOT_APPROVED');
        error.status = 403;
        throw error;
      }

      const hospital = await query(
        `SELECT hospital_id
         FROM saved_hospital
         WHERE hospital_id = $1 AND user_id = $2`,
        [hospitalId, user_id],
        client
      );

      if (!hospital.rowCount) {
        const error = new Error('HOSPITAL_NOT_FOUND');
        error.status = 404;
        throw error;
      }

      const fields = [];
      const values = [];
      const allowed = {
        name,
        address,
        phone,
        latitude,
        longitude,
        is_24h_emergency,
        notes,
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
        values.push(hospitalId);
        const result = await query(
          `UPDATE saved_hospital
           SET ${fields.join(', ')}
           WHERE hospital_id = $${values.length}
           RETURNING *`,
          values,
          client
        );
        updatedHospital = result.rows[0];
      } else {
        const result = await query(
          'SELECT * FROM saved_hospital WHERE hospital_id = $1',
          [hospitalId],
          client
        );
        updatedHospital = result.rows[0];
      }

      if (specialties !== undefined) {
        await query(
          'DELETE FROM hospital_specialty WHERE hospital_id = $1',
          [hospitalId],
          client
        );

        for (const specialty of specialties) {
          await query(
            `INSERT INTO hospital_specialty (hospital_id, specialty_name)
             VALUES ($1, $2)`,
            [hospitalId, specialty.trim()],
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

    getIO().to(`elder:${user_id}`).emit('saved_hospitals_synced', { action: 'updated', hospital: updated });

    return res.json({
      message: 'Hospital updated successfully',
      hospital: updated,
    });
  } catch (error) {
    if (error.status === 403 || error.status === 404) {
      return res.status(error.status).json({
        error: { code: error.message },
      });
    }

    next(error);
  }
});

export default router;
