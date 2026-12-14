import express from 'express';
import { query, withTransaction } from '../infra/db.js';
import { createAppError } from '../middleware/error-handler.js';
import { getIO } from '../infra/socket.js';

const router = express.Router();

// Get appointments for an elder
router.get('/', async (req, res, next) => {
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
      [elder_id]
    );

    return res.json({
      count: result.rowCount,
      appointments: result.rows,
    });
  } catch (error) {
    next(error);
  }
});

// Create a new appointment
router.post('/', async (req, res, next) => {
  try {
    const {
      user_id,
      caregiver_id,
      hospital_id,
      doctor_name,
      department,
      specialty,
      scheduled_at,
      companion_name,
      companion_relation,
      companion_phone,
      family_note,
      reminder_enabled = true,
    } = req.body;

    const optionalTextFields = [
      [department, 100],
      [specialty, 80],
      [companion_name, 100],
      [companion_relation, 40],
      [companion_phone, 20],
    ];

    const invalidOptionalField = optionalTextFields.some(
      ([value, maxLength]) =>
        value !== undefined &&
        value !== null &&
        (typeof value !== 'string' || value.length > maxLength)
    );

    const invalidFamilyNote =
      family_note !== undefined &&
      family_note !== null &&
      typeof family_note !== 'string';

    if (
      !user_id ||
      !caregiver_id ||
      invalidOptionalField ||
      invalidFamilyNote ||
      typeof doctor_name !== 'string' ||
      !doctor_name.trim() ||
      typeof scheduled_at !== 'string' ||
      !scheduled_at.trim() ||
      (reminder_enabled !== true && reminder_enabled !== false)
    ) {
      return res.status(400).json({
        error: { code: 'INVALID_APPOINTMENT_DATA' },
      });
    }

    const isoDateWithTimezone =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

    const scheduledDate = new Date(scheduled_at);

    if (
      !isoDateWithTimezone.test(scheduled_at) ||
      Number.isNaN(scheduledDate.getTime())
    ) {
      return res.status(400).json({
        error: { code: 'INVALID_SCHEDULED_AT' },
      });
    }

    const appointment = await withTransaction(async (client) => {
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
        throw createAppError(403, 'CAREGIVER_NOT_APPROVED', '???? ??????? ??? ???? ??', 'Caregiver is not approved for this elder');
      }

      if (hospital_id) {
        const hospital = await query(
          `SELECT hospital_id
           FROM saved_hospital
           WHERE hospital_id = $1
             AND user_id = $2`,
          [hospital_id, user_id],
          client
        );

        if (!hospital.rowCount) {
          throw createAppError(
            404,
            'HOSPITAL_NOT_FOUND',
            '???????? ??? ??????',
            'Hospital not found for this elder'
          );
        }
      }

      const result = await query(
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
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          user_id,
          caregiver_id,
          hospital_id || null,
          doctor_name.trim(),
          department || null,
          specialty || null,
          scheduledDate.toISOString(),
          companion_name || null,
          companion_relation || null,
          companion_phone || null,
          family_note || null,
          reminder_enabled,
        ],
        client
      );

      return result.rows[0];
    });

    getIO().to(`elder:${user_id}`).emit('visit_plan_synced', {
      action: 'created',
      appointment,
    });

    return res.status(201).json({
      message: 'APPOINTMENT_CREATED',
      appointment,
    });
  } catch (error) {
    next(error);
  }
});


router.patch('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      user_id,
      caregiver_id,
      doctor_name,
      hospital_id,
      department,
      specialty,
      scheduled_at,
      companion_name,
      companion_relation,
      companion_phone,
      family_note,
      reminder_enabled,
    } = req.body;

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (![id, user_id, caregiver_id].every(value => uuidPattern.test(value || ''))) {
      return res.status(400).json({
        error: { code: 'INVALID_ID' },
      });
    }

    const fields = {
      doctor_name,
      hospital_id,
      department,
      specialty,
      scheduled_at,
      companion_name,
      companion_relation,
      companion_phone,
      family_note,
      reminder_enabled,
    };

    const columns = {
      doctor_name: 'doctor_name',
      hospital_id: 'hospital_id',
      department: 'department',
      specialty: 'specialty',
      scheduled_at: 'scheduled_at',
      companion_name: 'companion_name',
      companion_relation: 'companion_relation',
      companion_phone: 'companion_phone',
      family_note: 'family_note',
      reminder_enabled: 'reminder_enabled',
    };

    const updates = Object.entries(fields).filter(
      ([, value]) => value !== undefined
    );

    if (updates.length === 0) {
      return res.status(400).json({
        error: { code: 'NO_FIELDS_TO_UPDATE' },
      });
    }

    const optionalTextFields = [
      [department, 100],
      [specialty, 80],
      [companion_name, 100],
      [companion_relation, 40],
      [companion_phone, 20],
    ];

    if (
      optionalTextFields.some(([value, max]) =>
        value !== undefined &&
        value !== null &&
        (typeof value !== 'string' || value.length > max)
      ) ||
      (doctor_name !== undefined &&
        (typeof doctor_name !== 'string' ||
          doctor_name.trim().length === 0 ||
          doctor_name.length > 100)) ||
      (family_note !== undefined &&
        family_note !== null &&
        typeof family_note !== 'string') ||
      (reminder_enabled !== undefined &&
        typeof reminder_enabled !== 'boolean') ||
      (hospital_id !== undefined &&
        hospital_id !== null &&
        !uuidPattern.test(hospital_id))
    ) {
      return res.status(400).json({
        error: { code: 'INVALID_APPOINTMENT_DATA' },
      });
    }

    if (scheduled_at !== undefined) {
      const isoDateWithTimezone =
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

      if (
        typeof scheduled_at !== 'string' ||
        !isoDateWithTimezone.test(scheduled_at) ||
        Number.isNaN(new Date(scheduled_at).getTime())
      ) {
        return res.status(400).json({
          error: { code: 'INVALID_SCHEDULED_AT' },
        });
      }
    }

    const outcome = await withTransaction(async client => {
      const link = await client.query(
        `SELECT 1
         FROM elder_caregiver_link
         WHERE user_id = $1
           AND caregiver_id = $2
           AND consent_status = 'approved'`,
        [user_id, caregiver_id]
      );

      if (link.rowCount === 0) {
        return { error: 'CAREGIVER_NOT_APPROVED' };
      }

      if (hospital_id) {
        const hospital = await client.query(
          `SELECT 1
           FROM saved_hospital
           WHERE hospital_id = $1 AND user_id = $2`,
          [hospital_id, user_id]
        );

        if (hospital.rowCount === 0) {
          return { error: 'HOSPITAL_NOT_FOUND' };
        }
      }

      const values = [];
      const setClauses = updates.map(([key, value]) => {
        values.push(
          key === 'scheduled_at'
            ? new Date(value).toISOString()
            : value
        );
        return `${columns[key]} = $${values.length}`;
      });

      values.push(id, user_id);

      const result = await client.query(
        `UPDATE visit_plan
         SET ${setClauses.join(', ')}
         WHERE appointment_id = $${values.length - 1}
           AND user_id = $${values.length}
           AND status = 'upcoming'
         RETURNING *`,
        values
      );

      return { appointment: result.rows[0] || null };
    });

    if (outcome.error === 'CAREGIVER_NOT_APPROVED') {
      return res.status(403).json({
        error: { code: 'CAREGIVER_NOT_APPROVED' },
      });
    }

    if (outcome.error === 'HOSPITAL_NOT_FOUND') {
      return res.status(400).json({
        error: { code: 'HOSPITAL_NOT_FOUND' },
      });
    }

    if (!outcome.appointment) {
      return res.status(404).json({
        error: { code: 'APPOINTMENT_NOT_FOUND_OR_NOT_UPCOMING' },
      });
    }

    getIO().to(`elder:${user_id}`).emit('visit_plan_synced', {
      action: 'updated',
      appointment: outcome.appointment,
    });

    return res.json({
      message: 'Appointment updated successfully',
      appointment: outcome.appointment,
    });
  } catch (error) {
    next(error);
  }
});
router.patch('/:id/cancel', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { user_id, caregiver_id } = req.body;

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
      !uuidPattern.test(id) ||
      !uuidPattern.test(user_id || '') ||
      !uuidPattern.test(caregiver_id || '')
    ) {
      return res.status(400).json({
        error: { code: 'INVALID_APPOINTMENT_DATA' },
      });
    }

    const appointment = await withTransaction(async (client) => {
      const link = await client.query(
        `SELECT 1
         FROM elder_caregiver_link
         WHERE user_id = $1
           AND caregiver_id = $2
           AND consent_status = 'approved'`,
        [user_id, caregiver_id]
      );

      if (!link.rowCount) {
        throw createAppError(
          403,
          'CAREGIVER_NOT_APPROVED',
          'Caregiver is not approved for this elder'
        );
      }

      const result = await client.query(
        `UPDATE visit_plan
         SET status = 'cancelled'
         WHERE appointment_id = $1
           AND user_id = $2
           AND status = 'upcoming'
         RETURNING *`,
        [id, user_id]
      );

      if (!result.rowCount) {
        throw createAppError(
          404,
          'APPOINTMENT_NOT_FOUND',
          'Appointment not found or cannot be cancelled'
        );
      }

      return result.rows[0];
    });

    getIO()
      .to(`elder:${user_id}`)
      .emit('visit_plan_synced', { appointment });

    return res.json({
      message: 'APPOINTMENT_CANCELLED',
      appointment,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
