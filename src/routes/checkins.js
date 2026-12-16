import express from 'express';
import { query } from '../infra/db.js';
import { AppError } from '../middleware/error-handler.js';
import { requireAuth } from '../middleware/auth.js';
import { blockAdmin } from '../middleware/rbac.js';
import { createNoopSocketGateway } from '../infra/socket.js';
import { EVENTS } from '../infra/events.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ERROR_MESSAGES_AR = {
  INVALID_USER_ID: 'معرّف المسن غير صالح',
  FORBIDDEN: 'ليس لديك صلاحية لتنفيذ هذا الإجراء',
  CAREGIVER_CHECKIN_NOT_PERMITTED: 'يمكن للمسن فقط تسجيل الاطمئنان اليومي',
  INVALID_MOOD: 'الحالة المزاجية غير صالحة',
  INVALID_WATER_CUPS: 'عدد أكواب الماء غير صالح',
  INVALID_WALKING_MINUTES: 'عدد دقائق المشي غير صالح',
  INVALID_BOOLEAN_FIELD: 'إحدى القيم المنطقية غير صالحة',
  ELDER_NOT_FOUND: 'المسن غير موجود',
};

const fail = (status, code, messageEn) =>
  new AppError(status, code, ERROR_MESSAGES_AR[code] || 'الطلب غير صالح', messageEn);

export function createCheckinsRouter({ socket = createNoopSocketGateway() } = {}) {
  const router = express.Router();

  router.use(requireAuth, blockAdmin);

  router.post(
    '/',
    async (req, _res, next) => {
      try {
        const { user_id: elderId } = req.body;

        if (!UUID.test(elderId || '')) {
          return next(fail(400, 'INVALID_USER_ID', 'Invalid elder ID'));
        }

        if (req.user.role === 'elder') {
          if (req.user.user_id !== elderId) {
            return next(fail(403, 'FORBIDDEN', 'Access denied'));
          }
        } else if (req.user.role === 'family') {
          // No consent permission authorizes a caregiver to create a check-in:
          // `read_only` is read access, and the documented flow is "elder submits
          // check-in". Fail closed until a reviewer defines a caregiver permission.
          return next(
            fail(
              403,
              'CAREGIVER_CHECKIN_NOT_PERMITTED',
              'Check-ins can only be submitted by the elder'
            )
          );
        } else {
          return next(fail(403, 'FORBIDDEN', 'Access denied'));
        }

        next();
      } catch (error) {
        next(error);
      }
    },
    async (req, res, next) => {
      try {
        const {
          user_id: elderId,
          mood,
          took_medicines = false,
          water_cups = 0,
          walking_minutes = 0,
          drank_water = false,
          moved_today = false,
        } = req.body;

        if (!['happy', 'fine', 'tired'].includes(mood)) {
          throw fail(400, 'INVALID_MOOD', 'Invalid mood');
        }

        if (!Number.isInteger(water_cups) || water_cups < 0 || water_cups > 20) {
          throw fail(400, 'INVALID_WATER_CUPS', 'Invalid water cups');
        }

        if (!Number.isInteger(walking_minutes) || walking_minutes < 0 || walking_minutes > 180) {
          throw fail(400, 'INVALID_WALKING_MINUTES', 'Invalid walking minutes');
        }

        const booleanValues = [took_medicines, drank_water, moved_today];

        if (!booleanValues.every((value) => typeof value === 'boolean')) {
          throw fail(400, 'INVALID_BOOLEAN_FIELD', 'Invalid boolean field');
        }

        // Verify that the elder exists before inserting the check-in.
        const elderResult = await query('SELECT user_id FROM elder_user WHERE user_id = $1', [
          elderId,
        ]);

        if (elderResult.rows.length === 0) {
          throw fail(404, 'ELDER_NOT_FOUND', 'Elder not found');
        }

        const result = await query(
          `INSERT INTO daily_checkin (
            user_id,
            mood,
            took_medicines,
            water_cups,
            walking_minutes,
            drank_water,
            moved_today
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING *`,
          [elderId, mood, took_medicines, water_cups, walking_minutes, drank_water, moved_today]
        );

        const checkin = result.rows[0];

        const payload = {
          elder_id: elderId,
          status: 'checked_in',
          mood: checkin.mood,
          updated_at: checkin.created_at,
        };

        // The check-in is already saved; realtime fan-out must not turn it into a 500.
        try {
          socket.toElder(elderId, EVENTS.ELDER_STATUS_UPDATE, payload);

          const links = await query(
            `SELECT caregiver_id
             FROM elder_caregiver_link
             WHERE user_id = $1
               AND consent_status = 'approved'
               AND caregiver_daily_summary = TRUE`,
            [elderId]
          );

          for (const link of links.rows) {
            socket.toCaregiver(link.caregiver_id, EVENTS.ELDER_STATUS_UPDATE, payload);
          }
        } catch (socketError) {
          console.error('[checkins] Socket notification failed:', socketError.message);
        }

        return res.status(201).json({
          message: 'Check-in created successfully',
          checkin,
        });
      } catch (error) {
        next(error);
      }
    }
  );

  return router;
}

export default createCheckinsRouter;
