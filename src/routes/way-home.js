import express from 'express';
import { AppError } from '../middleware/error-handler.js';
import { requireAuth } from '../middleware/auth.js';
import { blockAdmin, requireConsent } from '../middleware/rbac.js';
import { getDirections } from '../infra/maps/googleMapsClient.js';

const router = express.Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MESSAGES_AR = {
  INVALID_COORDINATES: 'إحداثيات الموقع غير صالحة',
  FORBIDDEN: 'ليس لديك صلاحية لتنفيذ هذا الإجراء',
  INVALID_ELDER_ID: 'معرّف المسن غير صالح',
  INVALID_TRAVEL_MODE: 'وسيلة التنقل يجب أن تكون سيرًا أو بالسيارة',
};

function fail(status, code, messageEn) {
  return new AppError(status, code, MESSAGES_AR[code] || 'الطلب غير صالح', messageEn);
}

function parseCoordinate(value, name, min, max) {
  if (value === undefined || value === '' || !Number.isFinite(Number(value))) {
    throw fail(400, 'INVALID_COORDINATES', `${name} is required and must be numeric`);
  }

  const number = Number(value);

  if (number < min || number > max) {
    throw fail(400, 'INVALID_COORDINATES', `${name} is out of range`);
  }

  return number;
}

router.use(requireAuth, blockAdmin);

router.get('/route', async (req, res, next) => {
  try {
    const {
      elder_id: requestedElderId,
      origin_lat,
      origin_lng,
      dest_lat,
      dest_lng,
      mode = 'walking',
    } = req.query;

    let elderId = requestedElderId;

    if (req.user.role === 'elder') {
      elderId = req.user.user_id;

      if (requestedElderId && requestedElderId !== elderId) {
        throw fail(403, 'FORBIDDEN', 'Elders can only request their own route');
      }
    } else if (req.user.role === 'family') {
      if (!elderId || !UUID.test(elderId)) {
        throw fail(400, 'INVALID_ELDER_ID', 'A valid elder_id is required');
      }
    } else {
      throw fail(403, 'FORBIDDEN', 'Role is not allowed');
    }

    if (!UUID.test(elderId || '')) {
      throw fail(400, 'INVALID_ELDER_ID', 'Invalid elder ID');
    }

    const coordinates = {
      origin: {
        lat: parseCoordinate(origin_lat, 'origin_lat', -90, 90),
        lng: parseCoordinate(origin_lng, 'origin_lng', -180, 180),
      },
      destination: {
        lat: parseCoordinate(dest_lat, 'dest_lat', -90, 90),
        lng: parseCoordinate(dest_lng, 'dest_lng', -180, 180),
      },
    };

    if (!['walking', 'driving'].includes(mode)) {
      throw fail(400, 'INVALID_TRAVEL_MODE', 'Mode must be walking or driving');
    }

    if (req.user.role === 'family') {
      await new Promise((resolve, reject) => {
        requireConsent('share_location')(req, res, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }

    const route = await getDirections({
      origin: coordinates.origin,
      destination: coordinates.destination,
      mode,
    });

    return res.json(route);
  } catch (error) {
    return next(error);
  }
});

export default router;
