import express from 'express';
import multer from 'multer';
import { query } from '../infra/db.js';
import { getIO } from '../infra/socket.js';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];

    if (!allowedTypes.includes(file.mimetype)) {
      return cb(new Error('Only JPEG, PNG and WebP images are allowed'));
    }

    cb(null, true);
  },
});

router.post('/scan-box', upload.single('image'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      error: {
        code: 'IMAGE_REQUIRED',
        message: 'Please upload an image using the image field',
      },
    });
  }

  return res.status(503).json({
    error: {
      code: 'AI_SERVICE_NOT_CONFIGURED',
      message: 'Medication scanning service is not available yet',
    },
    image_received: true,
    image_size: req.file.size,
    image_type: req.file.mimetype,
  });
});
router.get('/', async (req, res, next) => {
  try {
    const { elder_id, date } = req.query;

    if (!elder_id) {
      return res.status(400).json({
        error: {
          code: 'MISSING_ELDER_ID',
          message: 'elder_id is required',
        },
      });
    }

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(elder_id)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_ELDER_ID',
          message: 'Invalid elder_id',
        },
      });
    }

    const selectedDate =
      date ||
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());

    if (!/^\d{4}-\d{2}-\d{2}$/.test(selectedDate)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_DATE',
          message: 'date must use YYYY-MM-DD format',
        },
      });
    }

    const result = await query(
      `SELECT *
       FROM reminder
       WHERE user_id = $1
         AND start_date <= $2::date
         AND (
           duration_days IS NULL
           OR start_date + duration_days >= $2::date
         )
       ORDER BY scheduled_time ASC`,
      [elder_id, selectedDate]
    );

    return res.status(200).json({
      date: selectedDate,
      reminders: result.rows,
    });
  } catch (error) {
    next(error);
  }
});


router.post('/', async (req, res, next) => {
  try {
    const {
      user_id,
      created_by_caregiver_id,
      type,
      title,
      dosage,
      instructions,
      scheduled_time,
      repeat_pattern = 'daily',
      start_date,
      duration_days,
      remaining_pills,
    } = req.body;

    if (!user_id || !type || !title || !scheduled_time) {
      return res.status(400).json({
        error: {
          code: 'MISSING_REQUIRED_FIELDS',
          message: 'user_id, type, title and scheduled_time are required',
        },
      });
    }

    if (!['med', 'routine'].includes(type)) {
      return res.status(400).json({
        error: { code: 'INVALID_TYPE', message: 'type must be med or routine' },
      });
    }

    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduled_time)) {
      return res.status(400).json({
        error: { code: 'INVALID_TIME', message: 'Use HH:MM format' },
      });
    }

    const result = await query(
      `INSERT INTO reminder (
        user_id, created_by_caregiver_id, type, title, dosage,
        instructions, scheduled_time, repeat_pattern, start_date,
        duration_days, remaining_pills, status
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7::time, $8, COALESCE($9::date, CURRENT_DATE),
        $10, $11, 'pending'
      )
      RETURNING *`,
      [
        user_id,
        created_by_caregiver_id || null,
        type,
        title,
        dosage || null,
        instructions || null,
        scheduled_time,
        repeat_pattern,
        start_date || null,
        duration_days ?? null,
        remaining_pills ?? null,
      ]
    );

    return res.status(201).json({
      message: 'Reminder created successfully',
      reminder: result.rows[0],
    });
  } catch (error) {
    next(error);
  }
});



router.patch('/:reminderId', async (req, res, next) => {
  try {
    const { reminderId } = req.params;
    const {
      title,
      dosage,
      instructions,
      scheduled_time,
      repeat_pattern,
      duration_days,
      remaining_pills,
      status,
    } = req.body;

    const result = await query(
      `UPDATE reminder
       SET title = COALESCE($1, title),
           dosage = COALESCE($2, dosage),
           instructions = COALESCE($3, instructions),
           scheduled_time = COALESCE($4::time, scheduled_time),
           repeat_pattern = COALESCE($5, repeat_pattern),
           duration_days = COALESCE($6, duration_days),
           remaining_pills = COALESCE($7, remaining_pills),
           status = COALESCE($8, status)
       WHERE reminder_id = $9
       RETURNING *`,
      [
        title ?? null,
        dosage ?? null,
        instructions ?? null,
        scheduled_time ?? null,
        repeat_pattern ?? null,
        duration_days ?? null,
        remaining_pills ?? null,
        status ?? null,
        reminderId,
      ]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: { code: 'REMINDER_NOT_FOUND' },
      });
    }

    return res.json({ reminder: result.rows[0] });
  } catch (error) {
    next(error);
  }
});

router.delete('/:reminderId', async (req, res, next) => {
  try {
    const result = await query(
      'DELETE FROM reminder WHERE reminder_id = $1 RETURNING reminder_id',
      [req.params.reminderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: { code: 'REMINDER_NOT_FOUND' },
      });
    }

    return res.json({
      message: 'Reminder deleted successfully',
      reminder_id: result.rows[0].reminder_id,
    });
  } catch (error) {
    next(error);
  }
});


router.post('/:reminderId/log-dose', async (req, res, next) => {
  try {
    const result = await query(
      `UPDATE reminder
       SET remaining_pills = GREATEST(remaining_pills - 1, 0),
           status = 'completed',
           completed_at = NOW()
       WHERE reminder_id = $1
         AND type = 'med'
       RETURNING *`,
      [req.params.reminderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: { code: 'MEDICATION_REMINDER_NOT_FOUND' },
      });
    }

    const reminder = result.rows[0];
const io = getIO();

io.to(`elder:${reminder.user_id}`).emit('reminder_synced', {
  reminder,
});

const lowStock =
  reminder.remaining_pills !== null &&
  reminder.remaining_pills <= 5;

if (lowStock) {
  io.to(`elder:${reminder.user_id}`).emit('low_stock_alert', {
    reminder_id: reminder.reminder_id,
    title: reminder.title,
    remaining_pills: reminder.remaining_pills,
  });
}

return res.json({
  message: 'Dose logged successfully',
  reminder,
  low_stock: lowStock,
});

  } catch (error) {
    next(error);
  }
});


router.patch('/:reminderId/refill', async (req, res, next) => {
  try {
    const { remaining_pills } = req.body;

    if (!Number.isInteger(remaining_pills) || remaining_pills < 0) {
      return res.status(400).json({
        error: {
          code: 'INVALID_REMAINING_PILLS',
          message: 'remaining_pills must be a non-negative integer',
        },
      });
    }

    const result = await query(
      `UPDATE reminder
       SET remaining_pills = $1
       WHERE reminder_id = $2
         AND type = 'med'
       RETURNING *`,
      [remaining_pills, req.params.reminderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: { code: 'MEDICATION_REMINDER_NOT_FOUND' },
      });
    }

    return res.json({
      message: 'Medication refill updated successfully',
      reminder: result.rows[0],
    });
  } catch (error) {
    next(error);
  }
});





export default router;
