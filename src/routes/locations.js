import express from 'express';
import { query } from '../infra/db.js';

const router = express.Router();

const ALLOWED_CONTEXTS = [
  'hosp',
  'home',
  'sos',
  'way_home',
  'nearby',
  'safe_zone',
];

router.post('/log', async (req, res, next) => {
  try {
    const { user_id, latitude, longitude, context } = req.body;

    if (
      !user_id ||
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180 ||
      !ALLOWED_CONTEXTS.includes(context)
    ) {
      return res.status(400).json({
        error: { code: 'INVALID_LOCATION_DATA' },
      });
    }

    const elder = await query(
      'SELECT user_id FROM elder_user WHERE user_id = $1',
      [user_id]
    );

    if (!elder.rowCount) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
    }

    const result = await query(
      `INSERT INTO location_log (user_id, latitude, longitude, context)
       VALUES ($1, $2, $3, $4)
       RETURNING location_id, user_id, latitude, longitude, context, timestamp`,
      [user_id, latitude, longitude, context]
    );

    return res.status(201).json({
      message: 'Location logged successfully',
      location: result.rows[0],
    });
  } catch (error) {
    next(error);
  }
});

export default router;
