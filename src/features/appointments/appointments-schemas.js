import { z } from 'zod';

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
