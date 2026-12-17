import multer from 'multer';

import { AppError } from '../../middleware/error-handler.js';
import { EVENTS } from '../../infra/events.js';
import { validate } from '../../utils/validate.js';

import { createScanService } from './reminders-scan.js';

import {
  listRemindersQuerySchema,
  createReminderSchema,
  updateReminderSchema,
  doseStatusSchema,
  refillSchema,
} from './reminders-schemas.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function appError(status, code, messageAr, messageEn) {
  return new AppError(status, code, messageAr, messageEn);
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

function getCairoDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function validateWith(schema, source) {
  return (req, _res, next) => {
    try {
      // Express 5 exposes req.query as a read-only getter, so only the body is
      // replaced with its parsed value; query input is validated in place.
      const parsed = validate(schema, queryOrBody(req, source));
      if (source === 'body') req.body = parsed;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function queryOrBody(req, source) {
  if (source === 'query') return req.normalizedQuery ?? req.query ?? {};
  return req[source] ?? {};
}

// Translate multer failures (size limit, unexpected field) into bilingual 400s.
function handleUpload(uploadMiddleware) {
  return (req, res, next) => {
    uploadMiddleware(req, res, (error) => {
      if (!error) return next();
      if (error instanceof AppError) return next(error);

      if (error.code === 'LIMIT_FILE_SIZE') {
        return next(
          appError(
            400,
            'IMAGE_TOO_LARGE',
            'حجم الصورة يتجاوز الحد المسموح (4 ميجابايت)',
            'Image exceeds the 4 MB limit'
          )
        );
      }

      if (error.name === 'MulterError') {
        return next(
          appError(
            400,
            'INVALID_UPLOAD',
            'ملف الرفع غير صالح. استخدم الحقل image بملف واحد',
            'Invalid upload. Send a single file in the image field'
          )
        );
      }

      return next(error);
    });
  };
}

function createImageUpload() {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => {
      if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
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

  return handleUpload(upload.single('image'));
}

export function createRemindersController({ service, scanService = createScanService() }) {
  const emit = (elderId, event, payload) => service.publish(elderId, event, payload);

  return {
    // --- request middleware -------------------------------------------------

    validateGetReminders: validateWith(listRemindersQuerySchema, 'query'),
    validateCreateReminder: validateWith(createReminderSchema, 'body'),
    validateUpdateReminder: validateWith(updateReminderSchema, 'body'),
    validateDoseStatus: validateWith(doseStatusSchema, 'body'),
    validateRefill: validateWith(refillSchema, 'body'),

    scanUpload: createImageUpload(),

    // An elder who omits elder_id reads their own reminders. Callers who send
    // an elder_id (including a different one) are left to the consent check.
    defaultElderToSelf(req, _res, next) {
      const source = req.normalizedQuery ?? req.query ?? {};
      if (req.user?.role === 'elder' && !source.elder_id) {
        req.normalizedQuery = { ...source, elder_id: req.user.user_id };
      }
      return next();
    },

    setScanElder(req, _res, next) {
      try {
        const elderId = req.body?.elder_id || req.get('X-Elder-Id');

        validateUuid(elderId, 'elder_id');
        req.params.elderId = elderId;

        return next();
      } catch (error) {
        return next(error);
      }
    },

    async loadReminderElder(req, _res, next) {
      try {
        const reminderId = req.params.reminderId;

        validateUuid(reminderId, 'reminder_id');

        const owner = await service.getReminderElder(reminderId);

        if (!owner) {
          throw appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found');
        }

        req.params.elderId = owner.user_id;

        return next();
      } catch (error) {
        return next(error);
      }
    },

    // --- handlers -----------------------------------------------------------

    async scanBox(req, res, next) {
      try {
        if (!req.file) {
          throw appError(
            400,
            'IMAGE_REQUIRED',
            'يرجى رفع صورة باستخدام الحقل image',
            'Please upload an image using the image field'
          );
        }

        const result = await scanService.scanMedicationBox(req.file);
        return res.status(200).json(result);
      } catch (error) {
        return next(error);
      }
    },

    async getReminders(req, res, next) {
      try {
        const query = req.normalizedQuery ?? req.query;
        const selectedDate = query.date || getCairoDate();
        const reminders = await service.getReminders(query.elder_id, selectedDate);

        return res.status(200).json({
          date: selectedDate,
          reminders,
        });
      } catch (error) {
        return next(error);
      }
    },

    async createReminder(req, res, next) {
      try {
        const reminder = await service.addReminder({
          elderId: req.body.elder_id,
          caregiverId: req.user.user_id,
          type: req.body.type,
          title: req.body.title.trim(),
          dosage: req.body.dosage,
          instructions: req.body.instructions,
          scheduledTime: req.body.scheduled_time,
          repeatPattern: req.body.repeat_pattern ?? 'daily',
          startDate: req.body.start_date ?? null,
          durationDays: req.body.duration_days ?? null,
          remainingPills: req.body.remaining_pills ?? null,
        });

        await emit(reminder.user_id, EVENTS.REMINDER_SYNCED, { reminder });

        return res.status(201).json({
          message: 'Reminder created successfully',
          reminder,
        });
      } catch (error) {
        return next(error);
      }
    },

    async updateReminder(req, res, next) {
      try {
        const reminder = await service.editReminder(req.params.reminderId, req.params.elderId, {
          title: req.body.title?.trim(),
          dosage: req.body.dosage,
          instructions: req.body.instructions,
          scheduledTime: req.body.scheduled_time,
          repeatPattern: req.body.repeat_pattern,
          durationDays: req.body.duration_days,
        });

        if (!reminder) {
          throw appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found');
        }

        await emit(reminder.user_id, EVENTS.REMINDER_SYNCED, { reminder });

        return res.json({ reminder });
      } catch (error) {
        return next(error);
      }
    },

    async deleteReminder(req, res, next) {
      try {
        const deleted = await service.removeReminder(req.params.reminderId, req.params.elderId);

        if (!deleted) {
          throw appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found');
        }

        await emit(deleted.user_id, EVENTS.REMINDER_REMOVED, {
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
    },

    async logDose(req, res, next) {
      try {
        const requestedStatus = req.body.status || 'completed';

        if (!['pending', 'completed', 'skipped', 'missed'].includes(requestedStatus)) {
          throw appError(
            400,
            'INVALID_DOSE_STATUS',
            'حالة الجرعة غير صالحة',
            'Dose status must be pending, completed, skipped, or missed'
          );
        }

        const result = await service.logDose(
          req.params.reminderId,
          req.params.elderId,
          requestedStatus,
          req.user.user_id,
          req.user.role
        );

        await emit(result.reminder.user_id, EVENTS.REMINDER_SYNCED, {
          reminder: result.reminder,
        });

        // Implementation decision: an elder newly completing a MEDICATION dose
        // reports status `took_medicine` with a null mood. Routine reminders,
        // skipped, missed, pending, repeated and caregiver-logged doses do not.
        if (
          req.user.role === 'elder' &&
          requestedStatus === 'completed' &&
          result.transitioned &&
          result.reminder.type === 'med'
        ) {
          await emit(result.reminder.user_id, EVENTS.ELDER_STATUS_UPDATE, {
            elder_id: result.reminder.user_id,
            status: 'took_medicine',
            mood: null,
            updated_at: new Date(result.reminder.completed_at ?? Date.now()).toISOString(),
          });
        }

        if (result.lowStock) {
          await emit(result.reminder.user_id, EVENTS.LOW_STOCK_ALERT, {
            reminder_id: result.reminder.reminder_id,
            title: result.reminder.title,
            remaining_pills: result.reminder.remaining_pills,
          });
        }

        return res.json({
          message: 'Dose status updated successfully',
          reminder: result.reminder,
          low_stock: result.lowStock,
        });
      } catch (error) {
        return next(error);
      }
    },

    async refillReminder(req, res, next) {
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

        const reminder = await service.refillMedication(
          req.params.reminderId,
          req.params.elderId,
          remainingPills
        );

        if (!reminder) {
          throw appError(
            404,
            'MEDICATION_REMINDER_NOT_FOUND',
            'تذكير الدواء غير موجود',
            'Medication reminder not found'
          );
        }

        await emit(reminder.user_id, EVENTS.REMINDER_SYNCED, { reminder });

        return res.json({
          message: 'Medication refill updated successfully',
          reminder,
        });
      } catch (error) {
        return next(error);
      }
    },
  };
}
