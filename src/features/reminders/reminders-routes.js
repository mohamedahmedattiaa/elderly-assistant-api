import express from 'express';
import multer from 'multer';

import { query } from '../../infra/db.js';
import { createNoopSocketGateway } from '../../infra/socket.js';

import { requireAuth } from '../../middleware/auth.js';
import {
  blockAdmin,
  requireRole,
  requireConsent,
  requireMobileClientAuthorization,
} from '../../middleware/rbac.js';
import { idempotency } from '../../middleware/idempotency.js';
import { AppError } from '../../middleware/error-handler.js';
import { validate } from '../../utils/validate.js';

import {
  listRemindersQuerySchema,
  createReminderSchema,
  updateReminderSchema,
  doseStatusSchema,
  refillSchema,
} from './reminders-schemas.js';

import { getReminderElder as findReminderElder } from './reminders-service.js';

import {
  getRemindersController,
  createReminderController,
  updateReminderController,
  deleteReminderController,
  logDoseController,
  refillReminderController,
} from './reminders-controller.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

async function loadReminderElder(req, _res, next) {
  try {
    const reminderId = req.params.reminderId;

    validateUuid(reminderId, 'reminder_id');

    const owner = await findReminderElder(reminderId);

    if (!owner) {
      throw appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found');
    }

    req.params.elderId = owner.user_id;

    return next();
  } catch (error) {
    return next(error);
  }
}

function validateWith(schema, source) {
  return (req, _res, next) => {
    try {
      // Express 5 exposes req.query as a read-only getter, so only the body is
      // replaced with its parsed value; query input is validated in place.
      const parsed = validate(schema, req[source] ?? {});
      if (source === 'body') req.body = parsed;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

// The controller defaults a missing date to today (Africa/Cairo).
const validateGetReminders = validateWith(listRemindersQuerySchema, 'query');

const validateCreateReminder = validateWith(createReminderSchema, 'body');
const validateUpdateReminder = validateWith(updateReminderSchema, 'body');
const validateDoseStatus = validateWith(doseStatusSchema, 'body');
const validateRefill = validateWith(refillSchema, 'body');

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

  // Socket event callback used by controllers.
  router.use((req, _res, next) => {
    req.emitReminderEvent = (elderId, eventName, payload) =>
      emitToElderAndCaregivers(socket, elderId, eventName, payload);

    next();
  });

  // Scan medication box
  router.post(
    '/scan-box',
    requireRole('family'),
    handleUpload(upload.single('image')),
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
    validateGetReminders,
    getRemindersController
  );

  // Create reminder
  router.post(
    '/',
    requireRole('family'),
    requireMobileClientAuthorization,
    requireConsent('share_meds'),
    idempotencyMiddleware,
    validateCreateReminder,
    createReminderController
  );

  // Update reminder
  router.patch(
    '/:reminderId',
    requireRole('family'),
    requireMobileClientAuthorization,
    loadReminderElder,
    requireConsent('share_meds'),
    idempotencyMiddleware,
    validateUpdateReminder,
    updateReminderController
  );

  // Delete reminder
  router.delete(
    '/:reminderId',
    requireRole('family'),
    requireMobileClientAuthorization,
    loadReminderElder,
    requireConsent('share_meds'),
    idempotencyMiddleware,
    deleteReminderController
  );

  // Log medication dose
  router.post(
    '/:reminderId/log-dose',
    requireRole('family', 'elder'),
    requireMobileClientAuthorization,
    loadReminderElder,
    requireConsent('share_meds'),
    requireIdempotencyKey,
    idempotencyMiddleware,
    validateDoseStatus,
    logDoseController
  );

  // Refill medication
  router.patch(
    '/:reminderId/refill',
    requireRole('family'),
    requireMobileClientAuthorization,
    loadReminderElder,
    requireConsent('share_meds'),
    requireIdempotencyKey,
    idempotencyMiddleware,
    validateRefill,
    refillReminderController
  );

  return router;
}
