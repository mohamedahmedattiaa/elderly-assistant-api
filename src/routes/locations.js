import express from 'express';
import { query } from '../infra/db.js';
import { AppError } from '../middleware/error-handler.js';
import { requireAuth } from '../middleware/auth.js';
import { blockAdmin, requireConsent } from '../middleware/rbac.js';

const router = express.Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONTEXT_MAPPING = {
  hospital_search: 'hosp',
  way_home: 'way_home',
  sos: 'sos',
};

const ERROR_MESSAGES_AR = {
  INVALID_USER_ID: 'معرّف المسن غير صالح',
  FORBIDDEN: 'ليس لديك صلاحية لتنفيذ هذا الإجراء',
  INVALID_LOCATION_DATA: 'بيانات الموقع غير صالحة',
  ELDER_NOT_FOUND: 'المسن غير موجود',
};

const fail = (status, code, messageEn) =>
  new AppError(status, code, ERROR_MESSAGES_AR[code] || 'الطلب غير صالح', messageEn);

router.use(requireAuth, blockAdmin);

router.post(
  '/log',
  async (req, _res, next) => {
    const elderId = req.body.user_id;

    if (!UUID.test(elderId || '')) {
      return next(fail(400, 'INVALID_USER_ID', 'Invalid user ID'));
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

    req.params.elderId = elderId;
    return requireConsent('share_location')(req, _res, next);
  },
  async (req, res, next) => {
    try {
      const { user_id: elderId, lat, lng, context } = req.body;

      if (
        typeof lat !== 'number' ||
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90 ||
        typeof lng !== 'number' ||
        !Number.isFinite(lng) ||
        lng < -180 ||
        lng > 180 ||
        !Object.hasOwn(CONTEXT_MAPPING, context)
      ) {
        throw fail(400, 'INVALID_LOCATION_DATA', 'Invalid location data');
      }

      const elderResult = await query('SELECT user_id FROM elder_user WHERE user_id = $1', [
        elderId,
      ]);

      if (elderResult.rows.length === 0) {
        throw fail(404, 'ELDER_NOT_FOUND', 'Elder not found');
      }

      const databaseContext = CONTEXT_MAPPING[context];

      const result = await query(
        `INSERT INTO location_log (
          user_id,
          latitude,
          longitude,
          context
        )
        VALUES ($1, $2, $3, $4)
        RETURNING
          location_id,
          user_id,
          latitude,
          longitude,
          context,
          timestamp`,
        [elderId, lat, lng, databaseContext]
      );

      return res.status(201).json({
        message: 'Location logged successfully',
        location: result.rows[0],
      });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
