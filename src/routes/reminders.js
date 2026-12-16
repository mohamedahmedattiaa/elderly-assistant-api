import express from 'express';
import multer from 'multer';
import { query, withTransaction } from '../infra/db.js';
import { createNoopSocketGateway } from '../infra/socket.js';
import { EVENTS } from '../infra/events.js';
import { requireAuth } from '../middleware/auth.js';
import { blockAdmin, requireRole, requireConsent } from '../middleware/rbac.js';
import { idempotency } from '../middleware/idempotency.js';
import { AppError } from '../middleware/error-handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function appError(status, code, messageAr, messageEn) {
  return new AppError(status, code, messageAr, messageEn);
}

function requireIdempotencyKey(req, _res, next) {
  const key = req.get('Idempotency-Key') || req.get('X-Idempotency-Key');

  if (!key?.trim()) {
    return next(
      appError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'مفتاح منع تكرار العملية مطلوب',
        'Idempotency-Key header is required'
      )
    );
  }

  return next();
}

function validateUuid(value, fieldName) {
  if (!value || !UUID_PATTERN.test(value)) {
    throw appError(
      400,
      `INVALID_${fieldName.toUpperCase()}`,
      'المعرّف غير صالح',
      `Invalid ${fieldName}`
    );
  }
}

function setScanElder(req, _res, next) {
  try {
    const elderId = req.body?.elder_id || req.get('X-Elder-Id');

    validateUuid(elderId, 'elder_id');
    req.params.elderId = elderId;

    return next();
  } catch (error) {
    return next(error);
  }
}

function getReminderElder(req, _res, next) {
  const reminderId = req.params.reminderId;

  if (!UUID_PATTERN.test(reminderId || '')) {
    return next(
      appError(400, 'INVALID_REMINDER_ID', 'معرّف التذكير غير صالح', 'Invalid reminder ID')
    );
  }

  query('SELECT user_id FROM reminder WHERE reminder_id = $1', [reminderId])
    .then((result) => {
      if (!result.rowCount) {
        return next(appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found'));
      }

      req.params.elderId = result.rows[0].user_id;
      return next();
    })
    .catch(next);
}

function emitEvent(socket, elderId, eventName, payload) {
  try {
    socket.toElder(elderId, eventName, payload);
  } catch (error) {
    console.error('[reminders] Socket notification failed:', error.message);
  }
}

async function emitToElderAndCaregivers(socket, elderId, eventName, payload) {
  emitEvent(socket, elderId, eventName, payload);

  try {
    const result = await query(
      `SELECT caregiver_id
       FROM elder_caregiver_link
       WHERE user_id = $1
         AND consent_status = 'approved'
         AND share_meds = true
         AND caregiver_med_notifs = true`,
      [elderId]
    );

    for (const row of result.rows) {
      try {
        socket.toCaregiver(row.caregiver_id, eventName, payload);
      } catch (error) {
        console.error('[reminders] Caregiver socket notification failed:', error.message);
      }
    }
  } catch (error) {
    console.error('[reminders] Caregiver lookup failed:', error.message);
  }
}

export function createRemindersRouter({
  socket = createNoopSocketGateway(),
  authMiddleware = requireAuth,
  idempotencyMiddleware = idempotency,
} = {}) {
  const router = express.Router();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 4 * 1024 * 1024,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];

      if (!allowedTypes.includes(file.mimetype)) {
        return cb(
          appError(
            400,
            'INVALID_IMAGE_TYPE',
            'نوع الصورة غير مدعوم. استخدم JPEG أو PNG أو WebP',
            'Only JPEG, PNG and WebP images are allowed'
          )
        );
      }

      return cb(null, true);
    },
  });

  router.use(authMiddleware, blockAdmin);

  // Scan medication box
  router.post(
    '/scan-box',
    requireRole('family'),
    upload.single('image'),
    setScanElder,
    requireConsent('share_meds'),
    (req, res, next) => {
      if (!req.file) {
        return next(
          appError(
            400,
            'IMAGE_REQUIRED',
            'يرجى رفع صورة باستخدام الحقل image',
            'Please upload an image using the image field'
          )
        );
      }

      return res.status(503).json({
        error: {
          code: 'AI_SERVICE_NOT_CONFIGURED',
          message_ar: 'خدمة فحص الدواء غير متاحة حاليًا',
          message_en: 'Medication scanning service is not available yet',
        },
        image_received: true,
        image_size: req.file.size,
        image_type: req.file.mimetype,
      });
    }
  );

  // Get reminders
  router.get(
    '/',
    requireRole('family', 'elder'),
    requireConsent('share_meds'),
    async (req, res, next) => {
      try {
        const elderId = req.query.elder_id;
        const { date } = req.query;

        validateUuid(elderId, 'elder_id');

        const selectedDate =
          date ||
          new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Cairo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date());

        if (!/^\d{4}-\d{2}-\d{2}$/.test(selectedDate)) {
          throw appError(
            400,
            'INVALID_DATE',
            'التاريخ يجب أن يكون بصيغة YYYY-MM-DD',
            'date must use YYYY-MM-DD format'
          );
        }

        const result = await query(
          `SELECT *
           FROM reminder
           WHERE user_id = $1
             AND start_date <= $2::date
             AND (
               duration_days IS NULL
               OR start_date + duration_days > $2::date
             )
           ORDER BY scheduled_time ASC`,
          [elderId, selectedDate]
        );

        return res.status(200).json({
          date: selectedDate,
          reminders: result.rows,
        });
      } catch (error) {
        return next(error);
      }
    }
  );

  // Create reminder
  router.post(
    '/',
    requireRole('family'),
    requireConsent('share_meds'),
    idempotencyMiddleware,
    async (req, res, next) => {
      try {
        const {
          elder_id: elderId,
          type,
          title,
          dosage,
          instructions,
          scheduled_time: scheduledTime,
          repeat_pattern: repeatPattern = 'daily',
          start_date: startDate,
          duration_days: durationDays,
          remaining_pills: remainingPills,
        } = req.body;

        validateUuid(elderId, 'elder_id');

        if (
          !['med', 'routine'].includes(type) ||
          typeof title !== 'string' ||
          !title.trim() ||
          title.trim().length > 120 ||
          !scheduledTime
        ) {
          throw appError(
            400,
            'INVALID_REMINDER_DATA',
            'بيانات التذكير المطلوبة غير صالحة',
            'Required reminder data is invalid'
          );
        }

        if (dosage != null && (typeof dosage !== 'string' || dosage.length > 80)) {
          throw appError(400, 'INVALID_DOSAGE', 'الجرعة غير صالحة', 'Invalid dosage');
        }

        if (
          instructions != null &&
          (typeof instructions !== 'string' || instructions.length > 255)
        ) {
          throw appError(
            400,
            'INVALID_INSTRUCTIONS',
            'التعليمات غير صالحة',
            'Invalid instructions'
          );
        }

        // Validate scheduled_time format: HH:MM
        if (typeof scheduledTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduledTime)) {
          throw appError(
            400,
            'INVALID_TIME',
            'الوقت يجب أن يكون بصيغة HH:MM',
            'scheduled_time must use HH:MM format'
          );
        }

        if (!['daily', 'alt', 'days', 'wk'].includes(repeatPattern)) {
          throw appError(
            400,
            'INVALID_REPEAT_PATTERN',
            'نمط التكرار غير صالح',
            'Invalid repeat_pattern'
          );
        }

        if (durationDays != null && (!Number.isInteger(durationDays) || durationDays <= 0)) {
          throw appError(
            400,
            'INVALID_DURATION',
            'مدة التذكير يجب أن تكون رقمًا موجبًا',
            'duration_days must be a positive integer'
          );
        }

        if (remainingPills != null && (!Number.isInteger(remainingPills) || remainingPills < 0)) {
          throw appError(
            400,
            'INVALID_REMAINING_PILLS',
            'عدد الأقراص يجب أن يكون صفرًا أو أكثر',
            'remaining_pills must be a non-negative integer'
          );
        }

        const result = await query(
          `INSERT INTO reminder (
            user_id, created_by_caregiver_id, type, title, dosage,
            instructions, scheduled_time, repeat_pattern, start_date,
            duration_days, remaining_pills, status
          )
          VALUES (
            $1, $2, $3, $4, $5, $6, $7::time, $8,
            COALESCE($9::date, CURRENT_DATE), $10, $11, 'pending'
          )
          RETURNING *`,
          [
            elderId,
            req.user.user_id,
            type,
            title.trim(),
            dosage ?? null,
            instructions ?? null,
            scheduledTime,
            repeatPattern,
            startDate || null,
            durationDays ?? null,
            remainingPills ?? null,
          ]
        );

        const reminder = result.rows[0];

        await emitToElderAndCaregivers(socket, elderId, EVENTS.REMINDER_SYNCED, { reminder });

        return res.status(201).json({
          message: 'Reminder created successfully',
          reminder,
        });
      } catch (error) {
        return next(error);
      }
    }
  );

  // Update reminder
  router.patch(
    '/:reminderId',
    getReminderElder,
    requireRole('family'),
    requireConsent('share_meds'),
    idempotencyMiddleware,
    async (req, res, next) => {
      try {
        const {
          title,
          dosage,
          instructions,
          scheduled_time: scheduledTime,
          repeat_pattern: repeatPattern,
          duration_days: durationDays,
        } = req.body;

        if (
          title === undefined &&
          dosage === undefined &&
          instructions === undefined &&
          scheduledTime === undefined &&
          repeatPattern === undefined &&
          durationDays === undefined
        ) {
          throw appError(
            400,
            'NO_FIELDS_TO_UPDATE',
            'لا توجد بيانات لتحديثها',
            'No fields were provided for update'
          );
        }

        const fields = [];
        const values = [];

        function addField(column, value) {
          values.push(value);
          fields.push(`${column} = $${values.length}`);
        }

        if (title !== undefined) {
          if (typeof title !== 'string' || !title.trim() || title.trim().length > 120) {
            throw appError(400, 'INVALID_TITLE', 'العنوان غير صالح', 'Invalid title');
          }

          addField('title', title.trim());
        }

        if (dosage !== undefined) {
          if (dosage !== null && (typeof dosage !== 'string' || dosage.length > 80)) {
            throw appError(400, 'INVALID_DOSAGE', 'الجرعة غير صالحة', 'Invalid dosage');
          }

          addField('dosage', dosage);
        }

        if (instructions !== undefined) {
          if (
            instructions !== null &&
            (typeof instructions !== 'string' || instructions.length > 255)
          ) {
            throw appError(
              400,
              'INVALID_INSTRUCTIONS',
              'التعليمات غير صالحة',
              'Invalid instructions'
            );
          }

          addField('instructions', instructions);
        }

        if (scheduledTime !== undefined) {
          if (
            typeof scheduledTime !== 'string' ||
            !/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduledTime)
          ) {
            throw appError(
              400,
              'INVALID_TIME',
              'الوقت يجب أن يكون بصيغة HH:MM',
              'scheduled_time must use HH:MM format'
            );
          }

          addField('scheduled_time', scheduledTime);
        }

        if (repeatPattern !== undefined) {
          if (!['daily', 'alt', 'days', 'wk'].includes(repeatPattern)) {
            throw appError(
              400,
              'INVALID_REPEAT_PATTERN',
              'نمط التكرار غير صالح',
              'Invalid repeat_pattern'
            );
          }

          addField('repeat_pattern', repeatPattern);
        }

        if (durationDays !== undefined) {
          if (durationDays !== null && (!Number.isInteger(durationDays) || durationDays <= 0)) {
            throw appError(
              400,
              'INVALID_DURATION',
              'مدة التذكير يجب أن تكون رقمًا موجبًا',
              'duration_days must be a positive integer'
            );
          }

          addField('duration_days', durationDays);
        }

        values.push(req.params.reminderId);
        const reminderIdIndex = values.length;

        values.push(req.params.elderId);
        const elderIdIndex = values.length;

        const result = await query(
          `UPDATE reminder
           SET ${fields.join(', ')}
           WHERE reminder_id = $${reminderIdIndex}
             AND user_id = $${elderIdIndex}
           RETURNING *`,
          values
        );

        if (!result.rowCount) {
          throw appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found');
        }

        const reminder = result.rows[0];

        await emitToElderAndCaregivers(socket, reminder.user_id, EVENTS.REMINDER_SYNCED, {
          reminder,
        });

        return res.json({ reminder });
      } catch (error) {
        return next(error);
      }
    }
  );

  // Delete reminder
  router.delete(
    '/:reminderId',
    getReminderElder,
    requireRole('family'),
    requireConsent('share_meds'),
    idempotencyMiddleware,
    async (req, res, next) => {
      try {
        const result = await query(
          `DELETE FROM reminder
           WHERE reminder_id = $1
             AND user_id = $2
           RETURNING reminder_id, user_id`,
          [req.params.reminderId, req.params.elderId]
        );

        if (!result.rowCount) {
          throw appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found');
        }

        const deleted = result.rows[0];

        await emitToElderAndCaregivers(socket, deleted.user_id, EVENTS.REMINDER_REMOVED, {
          reminder_id: deleted.reminder_id,
          elder_id: deleted.user_id,
        });

        return res.json({
          message: 'Reminder deleted successfully',
          reminder_id: deleted.reminder_id,
        });
      } catch (error) {
        return next(error);
      }
    }
  );

  // Log dose
  router.post(
    '/:reminderId/log-dose',
    getReminderElder,
    requireRole('family'),
    requireConsent('share_meds'),
    requireIdempotencyKey,
    idempotencyMiddleware,
    async (req, res, next) => {
      try {
        const requestedStatus = req.body.status || 'completed';

        if (!['pending', 'completed'].includes(requestedStatus)) {
          throw appError(
            400,
            'INVALID_DOSE_STATUS',
            'حالة الجرعة يجب أن تكون pending أو completed',
            'Dose status must be pending or completed'
          );
        }

        const transactionResult = await withTransaction(async (client) => {
          const locked = await query(
            `SELECT *
             FROM reminder
             WHERE reminder_id = $1
               AND user_id = $2
               AND type = 'med'
             FOR UPDATE`,
            [req.params.reminderId, req.params.elderId],
            client
          );

          if (!locked.rowCount) {
            throw appError(
              404,
              'MEDICATION_REMINDER_NOT_FOUND',
              'تذكير الدواء غير موجود',
              'Medication reminder not found'
            );
          }

          const current = locked.rows[0];
          const previousStatus = current.status;
          const transitioned = previousStatus !== requestedStatus;

          let nextPills = current.remaining_pills;

          if (transitioned && current.remaining_pills !== null) {
            if (requestedStatus === 'completed') {
              if (current.remaining_pills <= 0) {
                throw appError(
                  409,
                  'NO_REMAINING_PILLS',
                  'لا توجد أقراص متبقية لهذا الدواء',
                  'No remaining pills are available'
                );
              }

              nextPills = current.remaining_pills - 1;
            } else if (previousStatus === 'completed') {
              nextPills = current.remaining_pills + 1;
            }
          }

          const updated = await query(
            `UPDATE reminder
             SET status = $1,
                 remaining_pills = $2,
                 completed_at = CASE WHEN $1 = 'completed' THEN NOW() ELSE NULL END,
                 logged_by = CASE WHEN $1 = 'completed' THEN 'family' ELSE NULL END,
                 logged_by_name = CASE WHEN $1 = 'completed' THEN $3 ELSE NULL END
             WHERE reminder_id = $4
               AND user_id = $5
             RETURNING *`,
            [
              requestedStatus,
              nextPills,
              req.user.name || req.user.full_name || 'Caregiver',
              req.params.reminderId,
              req.params.elderId,
            ],
            client
          );

          const reminder = updated.rows[0];

          const lowStock =
            requestedStatus === 'completed' &&
            transitioned &&
            reminder.remaining_pills !== null &&
            reminder.remaining_pills <= 5;

          if (lowStock) {
            await query(
              `INSERT INTO notification (
                user_id, type, content, target_screen, reference_id
              )
              VALUES ($1, 'stock', $2, 'medications', $3)`,
              [
                reminder.user_id,
                `Low medication stock: ${reminder.title}. Remaining pills: ${reminder.remaining_pills}`,
                reminder.reminder_id,
              ],
              client
            );
          }

          return { reminder, lowStock };
        });

        const { reminder, lowStock } = transactionResult;

        await emitToElderAndCaregivers(socket, reminder.user_id, EVENTS.REMINDER_SYNCED, {
          reminder,
        });

        if (lowStock) {
          await emitToElderAndCaregivers(socket, reminder.user_id, EVENTS.LOW_STOCK_ALERT, {
            reminder_id: reminder.reminder_id,
            title: reminder.title,
            remaining_pills: reminder.remaining_pills,
          });
        }

        return res.json({
          message: 'Dose status updated successfully',
          reminder,
          low_stock: lowStock,
        });
      } catch (error) {
        return next(error);
      }
    }
  );

  // Refill medication
  router.patch(
    '/:reminderId/refill',
    getReminderElder,
    requireRole('family'),
    requireConsent('share_meds'),
    requireIdempotencyKey,
    idempotencyMiddleware,
    async (req, res, next) => {
      try {
        const { remaining_pills: remainingPills } = req.body;

        if (!Number.isInteger(remainingPills) || remainingPills < 0) {
          throw appError(
            400,
            'INVALID_REMAINING_PILLS',
            'عدد الأقراص يجب أن يكون صفرًا أو أكثر',
            'remaining_pills must be a non-negative integer'
          );
        }

        const result = await query(
          `UPDATE reminder
           SET remaining_pills = $1
           WHERE reminder_id = $2
             AND user_id = $3
             AND type = 'med'
           RETURNING *`,
          [remainingPills, req.params.reminderId, req.params.elderId]
        );

        if (!result.rowCount) {
          throw appError(
            404,
            'MEDICATION_REMINDER_NOT_FOUND',
            'تذكير الدواء غير موجود',
            'Medication reminder not found'
          );
        }

        const reminder = result.rows[0];

        await emitToElderAndCaregivers(socket, reminder.user_id, EVENTS.REMINDER_SYNCED, {
          reminder,
        });

        return res.json({
          message: 'Medication refill updated successfully',
          reminder,
        });
      } catch (error) {
        return next(error);
      }
    }
  );

  return router;
}
