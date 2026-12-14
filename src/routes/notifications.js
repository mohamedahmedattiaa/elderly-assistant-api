import express from 'express';
import { query } from '../infra/db.js';

const router = express.Router();

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get('/', async (req, res, next) => {
  try {
    const { user_id } = req.query;

    if (!user_id) {
      return res.status(400).json({
        error: { code: 'MISSING_USER_ID' },
      });
    }

    if (!uuidPattern.test(user_id)) {
      return res.status(400).json({
        error: { code: 'INVALID_USER_ID' },
      });
    }

    const result = await query(
      `SELECT *
       FROM notification
       WHERE user_id = $1
       ORDER BY COALESCE(delivered_at, scheduled_time) DESC NULLS LAST`,
      [user_id]
    );

    return res.json({
      notifications: result.rows,
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/read-all', async (req, res, next) => {
  try {
    const { user_id } = req.body;

    if (!user_id) {
      return res.status(400).json({
        error: { code: 'MISSING_USER_ID' },
      });
    }

    if (!uuidPattern.test(user_id)) {
      return res.status(400).json({
        error: { code: 'INVALID_USER_ID' },
      });
    }

    const result = await query(
      `UPDATE notification
       SET status = 'read'
       WHERE user_id = $1
         AND status = 'unread'
       RETURNING notification_id`,
      [user_id]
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
