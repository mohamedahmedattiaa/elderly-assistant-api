import express from 'express';
import { query } from '../infra/db.js';
import { getIO } from '../infra/socket.js';

const router = express.Router();

router.post('/', async (req, res, next) => {
  try {
    const {
      user_id,
      mood,
      took_medicines = false,
      water_cups = 0,
      walking_minutes = 0,
      drank_water = false,
      moved_today = false,
    } = req.body;

    if (!user_id || !mood) {
      return res.status(400).json({
        error: { code: 'MISSING_REQUIRED_FIELDS' },
      });
    }

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user_id)) {
      return res.status(400).json({
        error: { code: 'INVALID_USER_ID' },
      });
    }

    if (!['happy', 'fine', 'tired'].includes(mood)) {
      return res.status(400).json({
        error: { code: 'INVALID_MOOD' },
      });
    }

    if (!Number.isInteger(water_cups) || water_cups < 0 || water_cups > 20) {
      return res.status(400).json({
        error: { code: 'INVALID_WATER_CUPS' },
      });
    }

    if (!Number.isInteger(walking_minutes) || walking_minutes < 0 || walking_minutes > 180) {
      return res.status(400).json({
        error: { code: 'INVALID_WALKING_MINUTES' },
      });
    }

    const booleanValues = [took_medicines, drank_water, moved_today];

    if (!booleanValues.every(value => typeof value === 'boolean')) {
      return res.status(400).json({
        error: { code: 'INVALID_BOOLEAN_FIELD' },
      });
    }

    const result = await query(
      `INSERT INTO daily_checkin (
        user_id, mood, took_medicines, water_cups,
        walking_minutes, drank_water, moved_today
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *`,
      [
        user_id,
        mood,
        took_medicines,
        water_cups,
        walking_minutes,
        drank_water,
        moved_today,
      ]
    );

    const checkin = result.rows[0];

    getIO().to(`elder:${user_id}`).emit('elder_status_update', {
      checkin,
    });

    return res.status(201).json({
      message: 'Check-in created successfully',
      checkin,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
