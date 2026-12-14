import express from 'express';
import { query } from '../infra/db.js';

const router = express.Router();

router.get('/route', async (req, res, next) => {
  try {
    const { elder_id } = req.query;

    if (!elder_id) {
      return res.status(400).json({
        error: { code: 'ELDER_ID_REQUIRED' },
      });
    }

    const result = await query(
      `SELECT
         e.user_id,
         e.home_address,
         e.home_latitude,
         e.home_longitude,
         l.latitude AS current_latitude,
         l.longitude AS current_longitude,
         l.timestamp AS location_timestamp
       FROM elder_user e
       LEFT JOIN LATERAL (
         SELECT latitude, longitude, timestamp
         FROM location_log
         WHERE user_id = e.user_id
           AND context = 'way_home'
         ORDER BY timestamp DESC
         LIMIT 1
       ) l ON true
       WHERE e.user_id = $1`,
      [elder_id]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
    }

    const row = result.rows[0];

    if (row.home_latitude === null || row.home_longitude === null) {
      return res.status(409).json({
        error: { code: 'HOME_LOCATION_NOT_SET' },
      });
    }

    if (row.current_latitude === null || row.current_longitude === null) {
      return res.status(404).json({
        error: { code: 'CURRENT_LOCATION_NOT_FOUND' },
      });
    }

    return res.json({
      route: {
        origin: {
          latitude: row.current_latitude,
          longitude: row.current_longitude,
        },
        destination: {
          address: row.home_address,
          latitude: row.home_latitude,
          longitude: row.home_longitude,
        },
        last_location_at: row.location_timestamp,
        route_calculated: false,
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
