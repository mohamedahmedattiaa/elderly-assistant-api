import { z } from 'zod';

import { AppError } from '../../middleware/error-handler.js';
import { UUID_REGEX } from '../../utils/validate.js';

const ERROR_MESSAGES_AR = {
  INVALID_USER_ID: 'معرّف المسن غير صالح',
  FORBIDDEN: 'ليس لديك صلاحية لتنفيذ هذا الإجراء',
  CAREGIVER_CHECKIN_NOT_PERMITTED: 'يمكن للمسن فقط تسجيل الاطمئنان اليومي',
  INVALID_MOOD: 'الحالة المزاجية غير صالحة',
  INVALID_WATER_CUPS: 'عدد أكواب الماء غير صالح',
  INVALID_WALKING_MINUTES: 'عدد دقائق المشي غير صالح',
  INVALID_BOOLEAN_FIELD: 'إحدى القيم المنطقية غير صالحة',
  ELDER_NOT_FOUND: 'المسن غير موجود',
};

export const checkinError = (status, code, messageEn) =>
  new AppError(status, code, ERROR_MESSAGES_AR[code] || 'الطلب غير صالح', messageEn);

export const isUuid = (value) => UUID_REGEX.test(value || '');

// Keys are declared in the order the checks have always run (mood, cups,
// minutes, booleans) so the first failure keeps its established error code.
const checkinSchema = z.object({
  mood: z.enum(['happy', 'fine', 'tired']),
  water_cups: z.number().int().min(0).max(20).default(0),
  walking_minutes: z.number().int().min(0).max(180).default(0),
  took_medicines: z.boolean().default(false),
  drank_water: z.boolean().default(false),
  moved_today: z.boolean().default(false),
});

const FIELD_ERRORS = {
  mood: ['INVALID_MOOD', 'Invalid mood'],
  water_cups: ['INVALID_WATER_CUPS', 'Invalid water cups'],
  walking_minutes: ['INVALID_WALKING_MINUTES', 'Invalid walking minutes'],
  took_medicines: ['INVALID_BOOLEAN_FIELD', 'Invalid boolean field'],
  drank_water: ['INVALID_BOOLEAN_FIELD', 'Invalid boolean field'],
  moved_today: ['INVALID_BOOLEAN_FIELD', 'Invalid boolean field'],
};

export function parseCheckinInput(body) {
  const parsed = checkinSchema.safeParse(body ?? {});

  if (!parsed.success) {
    const [code, message] = FIELD_ERRORS[parsed.error.issues[0].path[0]] ?? [
      'INVALID_MOOD',
      'Invalid mood',
    ];
    throw checkinError(400, code, message);
  }

  return parsed.data;
}
