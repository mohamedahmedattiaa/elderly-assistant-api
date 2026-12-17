import { z } from 'zod';

import { UUID_REGEX } from '../../utils/validate.js';

export const ALLERGY_SEVERITIES = ['high', 'mod', 'low'];
export const DEFAULT_ALLERGY_SEVERITY = 'mod';

const BLOOD_TYPE = /^(A|B|AB|O)[+-]$/;

const text = (max) => z.string().trim().min(1).max(max);

const allergyEntry = z.union([
  text(100),
  z.object({
    name: text(100),
    severity: z.enum(ALLERGY_SEVERITIES),
  }),
]);

// PUT /api/elders/:elderId/medical-card.
//
// Every field is optional: an omitted field leaves the stored value untouched.
// An explicit null is never accepted (400) because the schema cannot represent
// "no value" for these columns, and clearing is expressed with [] / ''.
// The three doctor fields are all required together when any is supplied.
// elder_id, updated_at and updated_by_name are accepted so a GET payload can be
// sent back as-is; they are read-only and ignored (elder_id must match the URL).
export const updateMedicalCardSchema = z
  .object({
    elder_id: z.string().regex(UUID_REGEX, 'must be a valid UUID').optional(),
    blood_type: z.string().regex(BLOOD_TYPE, 'must be A, B, AB or O followed by + or -').optional(),
    allergies: z.array(allergyEntry).max(100).optional(),
    chronic_conditions: z.array(text(120)).max(100).optional(),
    doctor_name: text(100).optional(),
    doctor_specialty: text(150).optional(),
    doctor_phone: text(30).optional(),
    emergency_notes: z.string().optional(),
    updated_at: z.unknown().optional(),
    updated_by_name: z.unknown().optional(),
  })
  .refine(
    (body) => {
      const doctorFields = ['doctor_name', 'doctor_specialty', 'doctor_phone'];
      const present = doctorFields.filter((field) => body[field] !== undefined).length;
      return present === 0 || present === doctorFields.length;
    },
    {
      message: 'doctor_name, doctor_specialty and doctor_phone must be sent together',
      path: ['doctor_name'],
    }
  )
  .refine(
    (body) =>
      ['blood_type', 'allergies', 'chronic_conditions', 'doctor_name', 'emergency_notes'].some(
        (field) => body[field] !== undefined
      ),
    { message: 'at least one medical card field is required' }
  );

// Allergies: strings default to severity 'mod'; names are de-duplicated
// case-insensitively on the trimmed name and the later entry wins.
export function normalizeAllergies(entries) {
  const byName = new Map();
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    const severity = typeof entry === 'string' ? DEFAULT_ALLERGY_SEVERITY : entry.severity;
    const key = name.toLowerCase();
    byName.delete(key);
    byName.set(key, { name, severity });
  }
  return [...byName.values()];
}

// Chronic conditions: de-duplicated case-insensitively, later entry wins.
export function normalizeConditions(entries) {
  const byName = new Map();
  for (const name of entries) {
    const key = name.toLowerCase();
    byName.delete(key);
    byName.set(key, name);
  }
  return [...byName.values()];
}
