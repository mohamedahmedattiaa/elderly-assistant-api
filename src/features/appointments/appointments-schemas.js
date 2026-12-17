import { z } from 'zod';

import { AppError } from '../../middleware/error-handler.js';
import { UUID_REGEX } from '../../utils/validate.js';

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const uuid = z.string().regex(UUID_REGEX, 'must be a valid UUID');

const scheduledAt = z
  .string()
  .refine(
    (value) => ISO_DATETIME.test(value) && !Number.isNaN(new Date(value).getTime()),
    'must be an ISO-8601 date-time with a timezone'
  );

const doctorName = z
  .string()
  .max(100)
  .refine((value) => value.trim().length > 0, 'must not be blank');

const optionalText = (max) => z.string().max(max).nullish();

// Shared optional fields. The elder is identified by elder_id (a target, not an
// identity); the acting caregiver always comes from the authenticated user.
const optionalFields = {
  department: optionalText(100),
  specialty: optionalText(80),
  companion_name: optionalText(100),
  companion_relation: optionalText(40),
  companion_phone: optionalText(20),
  family_note: optionalText(500),
};

export const listAppointmentsQuerySchema = z.object({
  elder_id: uuid,
});

export const appointmentIdSchema = uuid;

export const createAppointmentSchema = z.object({
  elder_id: uuid,
  hospital_id: uuid.nullish(),
  doctor_name: doctorName,
  scheduled_at: scheduledAt,
  reminder_enabled: z.boolean().default(true),
  ...optionalFields,
});

export const updateAppointmentSchema = z
  .object({
    hospital_id: uuid.nullable().optional(),
    doctor_name: doctorName.optional(),
    scheduled_at: scheduledAt.optional(),
    reminder_enabled: z.boolean().optional(),
    ...Object.fromEntries(
      Object.entries(optionalFields).map(([key, schema]) => [key, schema.optional()])
    ),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'no fields to update',
  });

const ERROR_MESSAGES_AR = {
  INVALID_ID: 'معرّف الموعد غير صالح',
  APPOINTMENT_NOT_FOUND: 'الموعد غير موجود',
  INVALID_ELDER_ID: 'معرّف المسن غير صالح',
  INVALID_APPOINTMENT_DATA: 'بيانات الموعد غير صالحة',
  INVALID_SCHEDULED_AT: 'موعد الزيارة غير صالح',
  INVALID_HOSPITAL_ID: 'معرّف المستشفى غير صالح',
  HOSPITAL_NOT_FOUND: 'المستشفى غير موجود لهذا المسن',
  NO_FIELDS_TO_UPDATE: 'لا توجد بيانات لتحديثها',
  APPOINTMENT_NOT_FOUND_OR_NOT_UPCOMING: 'الموعد غير موجود أو لم يعد قادمًا',
};

export const appointmentError = (status, code, messageEn) =>
  new AppError(status, code, ERROR_MESSAGES_AR[code] || 'حدث خطأ في بيانات الموعد', messageEn);

const FIELD_ERROR_CODES = {
  elder_id: 'INVALID_ELDER_ID',
  scheduled_at: 'INVALID_SCHEDULED_AT',
  hospital_id: 'INVALID_HOSPITAL_ID',
};

// Validates with Zod but keeps this feature's bilingual error codes.
export function parseWith(schema, data, fallbackCode = 'INVALID_APPOINTMENT_DATA') {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;

  const issue = result.error.issues[0];
  const field = issue.path[0];
  const code = field
    ? FIELD_ERROR_CODES[field] || fallbackCode
    : fallbackCode === 'INVALID_APPOINTMENT_DATA' && issue.message === 'no fields to update'
      ? 'NO_FIELDS_TO_UPDATE'
      : fallbackCode;

  throw appointmentError(400, code, `${field ? `${field}: ` : ''}${issue.message}`);
}
