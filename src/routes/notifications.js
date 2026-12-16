import express from 'express';
import { query } from '../infra/db.js';
import { AppError } from '../middleware/error-handler.js';
import { requireAuth } from '../middleware/auth.js';
import { blockAdmin, requireConsent } from '../middleware/rbac.js';

const router = express.Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CATEGORY_TYPES = {
  all: null,
  meds: ['med', 'stock'],
  sos: ['sos'],
  daily: ['day', 'reassure'],
};

const ERROR_MESSAGES_AR = {
  INVALID_ELDER_ID: 'معرّف المسن غير صالح',
  FORBIDDEN: 'ليس لديك صلاحية للوصول إلى هذه البيانات',
  CAREGIVER_NOTIFICATION_WRITE_NOT_PERMITTED: 'يمكن للمسن فقط تعليم الإشعارات كمقروءة',
  INVALID_CATEGORY: 'فئة الإشعارات غير صالحة',
};

const fail = (status, code, messageEn) =>
  new AppError(status, code, ERROR_MESSAGES_AR[code] || 'الطلب غير صالح', messageEn);

router.use(requireAuth, blockAdmin);

function authorizeElder(req, res, next, { write = false } = {}) {
  const elderId = req.method === 'GET' ? req.query.elder_id : req.body.elder_id;

  if (!UUID.test(elderId || '')) {
    return next(fail(400, 'INVALID_ELDER_ID', 'Invalid elder ID'));
  }

  if (req.user.role === 'elder') {
    if (req.user.user_id !== elderId) {
      return next(fail(403, 'FORBIDDEN', 'Access denied'));
    }
    return next();
  }

  if (req.user.role !== 'family') {
    return next(fail(403, 'FORBIDDEN', 'Access denied'));
  }

  if (write) {
    // No consent permission authorizes a caregiver to change notification state:
    // `read_only` is read access, and notifications have no per-caregiver read
    // state. Fail closed until a reviewer defines the caregiver semantics.
    return next(
      fail(
        403,
        'CAREGIVER_NOTIFICATION_WRITE_NOT_PERMITTED',
        'Only the elder can mark notifications as read'
      )
    );
  }

  req.params.elderId = elderId;
  return requireConsent('read_only')(req, res, next);
}

const authorizeElderWrite = (req, res, next) => authorizeElder(req, res, next, { write: true });

router.get('/', authorizeElder, async (req, res, next) => {
  try {
    const elderId = req.query.elder_id;
    const category = req.query.category || 'all';

    if (!Object.hasOwn(CATEGORY_TYPES, category)) {
      throw fail(400, 'INVALID_CATEGORY', 'Invalid notification category');
    }

    const types = CATEGORY_TYPES[category];

    const result = types
      ? await query(
          `SELECT *
           FROM notification
           WHERE user_id = $1
             AND type = ANY($2::varchar[])
           ORDER BY COALESCE(delivered_at, scheduled_time)
             DESC NULLS LAST`,
          [elderId, types]
        )
      : await query(
          `SELECT *
           FROM notification
           WHERE user_id = $1
           ORDER BY COALESCE(delivered_at, scheduled_time)
             DESC NULLS LAST`,
          [elderId]
        );

    return res.json({
      notifications: result.rows,
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/read-all', authorizeElderWrite, async (req, res, next) => {
  try {
    const { elder_id: elderId } = req.body;

    const result = await query(
      `UPDATE notification
       SET status = 'read'
       WHERE user_id = $1
         AND status = 'unread'
       RETURNING notification_id`,
      [elderId]
    );

    return res.json({
      message: 'Notifications marked as read',
      updated_count: result.rowCount,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
