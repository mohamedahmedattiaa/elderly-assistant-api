import { z } from 'zod';

import { UUID_REGEX } from '../../utils/validate.js';

const uuid = z.string().regex(UUID_REGEX, 'must be a valid UUID');
const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must use YYYY-MM-DD format')
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  }, 'must be a real calendar date');
const time24h = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must use HH:MM format');
const repeatPattern = z.enum(['daily', 'alt', 'days', 'wk']);
const title = z.string().trim().min(1).max(120);
const dosage = z.string().max(80);
const instructions = z.string().max(255);
const durationDays = z.number().int().positive();
const remainingPills = z.number().int().min(0);

export const listRemindersQuerySchema = z.object({
  elder_id: uuid,
  date: dateOnly.optional(),
});

export const createReminderSchema = z.object({
  elder_id: uuid,
  type: z.enum(['med', 'routine']),
  title,
  dosage: dosage.nullish(),
  instructions: instructions.nullish(),
  scheduled_time: time24h,
  repeat_pattern: repeatPattern.default('daily'),
  start_date: dateOnly.nullish(),
  duration_days: durationDays.nullish(),
  remaining_pills: remainingPills.nullish(),
});

export const updateReminderSchema = z
  .object({
    title: title.optional(),
    dosage: dosage.nullable().optional(),
    instructions: instructions.nullable().optional(),
    scheduled_time: time24h.optional(),
    repeat_pattern: repeatPattern.optional(),
    duration_days: durationDays.nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'at least one updatable field is required',
  });

export const doseStatusSchema = z.object({
  status: z.enum(['pending', 'completed', 'skipped', 'missed']).default('completed'),
});

export const refillSchema = z.object({
  remaining_pills: remainingPills,
});
