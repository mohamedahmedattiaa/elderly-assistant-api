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
import {
  listAppointmentsQuerySchema,
  appointmentIdSchema,
  createAppointmentSchema,
  updateAppointmentSchema,
} from '../features/appointments/appointments-schemas.js';

const ERROR_MESSAGES_AR = {
  INVALID_ID: 'معرّف الموعد غير صالح',
  APPOINTMENT_NOT_FOUND: 'الموعد غير موجود',
  INVALID_ELDER_ID: 'معرّف المسن غير صالح',
  INVALID_APPOINTMENT_DATA: 'بيانات الموعد غير صالحة',
  INVALID_SCHEDULED_AT: 'موعد الزيارة غير صالح',
  INVALID_HOSPITAL_ID: 'معرّف المستشفى غير صالح',
  HOSPITAL_NOT_FOUND: 'المستشفى غير موجود لهذا المسن',
  NO_FIELDS_TO_UPDATE: 'لا توجد بيانات لتحديثها',
  APPOINTMENT_NOT_FOUND_OR_NOT_UPCOMING: 'الموعد غير موجود أو لم يعد قادمًا',
};

const fail = (status, code, messageEn) =>
  new AppError(status, code, ERROR_MESSAGES_AR[code] || 'حدث خطأ في بيانات الموعد', messageEn);

const FIELD_ERROR_CODES = {
  elder_id: 'INVALID_ELDER_ID',
  scheduled_at: 'INVALID_SCHEDULED_AT',
  hospital_id: 'INVALID_HOSPITAL_ID',
};

// Validates with Zod but keeps this route's bilingual error codes.
export function parseWith(schema, data, fallbackCode = 'INVALID_APPOINTMENT_DATA') {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;

  const issue = result.error.issues[0];
  const field = issue.path[0];
  const code = field
    ? FIELD_ERROR_CODES[field] || fallbackCode
    : fallbackCode === 'INVALID_APPOINTMENT_DATA' && issue.message === 'no fields to update'
      ? 'NO_FIELDS_TO_UPDATE'
      : fallbackCode;

  throw fail(400, code, `${field ? `${field}: ` : ''}${issue.message}`);
}

async function loadAppointmentElder(req, _res, next) {
  try {
    parseWith(appointmentIdSchema, req.params.id, 'INVALID_ID');

    const result = await query(
      `SELECT user_id
       FROM visit_plan
       WHERE appointment_id = $1`,
      [req.params.id]
    );

    if (!result.rowCount) {
      return next(fail(404, 'APPOINTMENT_NOT_FOUND', 'Appointment not found'));
    }

    req.params.elderId = result.rows[0].user_id;
    return next();
  } catch (error) {
    return next(error);
  }
}

async function emitVisitPlan(socket, elderId, appointment) {
  const payload = {
    appointment_id: appointment.appointment_id,
    user_id: elderId,
    hospital_id: appointment.hospital_id,
    doctor_name: appointment.doctor_name,
    department: appointment.department,
    specialty: appointment.specialty,
    scheduled_at: appointment.scheduled_at,
    companion_name: appointment.companion_name,
    companion_relation: appointment.companion_relation,
    companion_phone: appointment.companion_phone,
    family_note: appointment.family_note,
    reminder_enabled: appointment.reminder_enabled,
    status: appointment.status,
  };

  try {
    socket.toElder(elderId, EVENTS.VISIT_PLAN_SYNCED, payload);

    const links = await query(
      `SELECT caregiver_id
       FROM elder_caregiver_link
       WHERE user_id = $1
         AND consent_status = 'approved'`,
      [elderId]
    );

    for (const link of links.rows) {
      socket.toCaregiver(link.caregiver_id, EVENTS.VISIT_PLAN_SYNCED, payload);
    }
  } catch (error) {
    console.error('[appointments] Socket notification failed:', error);
  }
}

export function createAppointmentsRouter({ socket = createNoopSocketGateway() } = {}) {
  const router = express.Router();

  router.use(requireAuth, blockAdmin);

  // GET appointments
  router.get('/', async (req, res, next) => {
    try {
      const { elder_id: elderId } = parseWith(listAppointmentsQuerySchema, req.query);

      req.params.elderId = elderId;

      await new Promise((resolve, reject) => {
        requireConsent('read_only')(req, res, (error) => {
          if (error) return reject(error);
          resolve();
        });
      });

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
        [elderId]
      );

      const upcoming = [];
      const past = [];
      const now = Date.now();

      for (const appointment of result.rows) {
        if (
          appointment.status === 'upcoming' &&
          new Date(appointment.scheduled_at).getTime() >= now
        ) {
          upcoming.push(appointment);
        } else {
          past.push(appointment);
        }
      }

      return res.json({
        upcoming,
        past,
      });
    } catch (error) {
      return next(error);
    }
  });

  // POST appointment
  router.post(
    '/',
    requireRole('family'),
    requireMobileClientAuthorization,
    async (req, res, next) => {
      try {
        const {
          elder_id,
          hospital_id,
          doctor_name,
          department,
          specialty,
          scheduled_at,
          companion_name,
          companion_relation,
          companion_phone,
          family_note,
          reminder_enabled,
        } = parseWith(createAppointmentSchema, req.body);

        req.params.elderId = elder_id;

        await new Promise((resolve, reject) => {
          requireConsent('read_only')(req, res, (error) => {
            if (error) return reject(error);
            resolve();
          });
        });

        const caregiverId = req.user.user_id;

        const appointment = await withTransaction(async (client) => {
          if (hospital_id) {
            const hospital = await client.query(
              `SELECT hospital_id
               FROM saved_hospital
               WHERE hospital_id = $1
                 AND user_id = $2`,
              [hospital_id, elder_id]
            );

            if (!hospital.rowCount) {
              throw fail(404, 'HOSPITAL_NOT_FOUND', 'Hospital not found for this elder');
            }
          }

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
            [
              elder_id,
              caregiverId,
              hospital_id || null,
              doctor_name.trim(),
              department?.trim() || null,
              specialty?.trim() || null,
              new Date(scheduled_at).toISOString(),
              companion_name?.trim() || null,
              companion_relation?.trim() || null,
              companion_phone?.trim() || null,
              family_note?.trim() || null,
              reminder_enabled,
            ]
          );

          return result.rows[0];
        });

        await emitVisitPlan(socket, elder_id, appointment);

        return res.status(201).json({ appointment });
      } catch (error) {
        return next(error);
      }
    }
  );

  // PATCH appointment
  router.patch(
    '/:id',
    requireRole('family'),
    requireMobileClientAuthorization,
    loadAppointmentElder,
    requireConsent('read_only'),
    async (req, res, next) => {
      try {
        const { id, elderId } = req.params;
        const body = parseWith(updateAppointmentSchema, req.body);

        const allowed = {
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

        const updates = Object.entries(allowed).filter(([key]) => body[key] !== undefined);

        const appointment = await withTransaction(async (client) => {
          if (body.hospital_id) {
            const hospital = await client.query(
              `SELECT hospital_id
               FROM saved_hospital
               WHERE hospital_id = $1
                 AND user_id = $2`,
              [body.hospital_id, elderId]
            );

            if (!hospital.rowCount) {
              throw fail(404, 'HOSPITAL_NOT_FOUND', 'Hospital not found');
            }
          }

          const values = [];
          const sets = updates.map(([key]) => {
            let value = body[key];

            if (typeof value === 'string') {
              value = value.trim();
            }

            if (key === 'scheduled_at') {
              value = new Date(value).toISOString();
            }

            values.push(value);
            return `${allowed[key]} = $${values.length}`;
          });

          values.push(id, elderId);

          const result = await client.query(
            `UPDATE visit_plan
             SET ${sets.join(', ')}
             WHERE appointment_id = $${values.length - 1}
               AND user_id = $${values.length}
               AND status = 'upcoming'
             RETURNING *`,
            values
          );

          if (!result.rowCount) {
            throw fail(
              404,
              'APPOINTMENT_NOT_FOUND_OR_NOT_UPCOMING',
              'Appointment not found or not upcoming'
            );
          }

          return result.rows[0];
        });

        await emitVisitPlan(socket, elderId, appointment);

        return res.json({ appointment });
      } catch (error) {
        return next(error);
      }
    }
  );

  // Cancel appointment
  router.patch(
    '/:id/cancel',
    requireRole('family'),
    requireMobileClientAuthorization,
    loadAppointmentElder,
    requireConsent('read_only'),
    async (req, res, next) => {
      try {
        const elderId = req.params.elderId;

        const appointment = await withTransaction(async (client) => {
          const result = await client.query(
            `UPDATE visit_plan
             SET status = 'cancelled'
             WHERE appointment_id = $1
               AND user_id = $2
               AND status = 'upcoming'
             RETURNING *`,
            [req.params.id, elderId]
          );

          if (!result.rowCount) {
            throw fail(
              404,
              'APPOINTMENT_NOT_FOUND',
              'Appointment not found or cannot be cancelled'
            );
          }

          return result.rows[0];
        });

        await emitVisitPlan(socket, elderId, appointment);

        return res.json({ appointment });
      } catch (error) {
        return next(error);
      }
    }
  );

  return router;
}

export default createAppointmentsRouter;
