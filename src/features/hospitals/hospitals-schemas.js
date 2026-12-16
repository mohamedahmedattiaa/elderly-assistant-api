import { z } from 'zod';

import { AppError } from '../../middleware/error-handler.js';
import { toWesternDigits } from '../../middleware/normalize-phone.js';

export const HOSPITAL_NAME_CONSTRAINT = 'saved_hospital_user_id_name_key';

export const invalidData = () =>
  new AppError(
    400,
    'INVALID_HOSPITAL_DATA',
    'بيانات المستشفى غير صحيحة',
    'Hospital data is invalid'
  );

export const hospitalAlreadyExists = () =>
  new AppError(
    409,
    'HOSPITAL_ALREADY_EXISTS',
    'المستشفى مضافة بالفعل',
    'This hospital is already saved'
  );

// Egyptian phone numbers. Validation only: the value is stored exactly as the
// caller typed it (trimmed), so display formatting such as "+20 2 2415 0001"
// survives. Accepted once spaces, dashes, dots and brackets are removed, Arabic
// digits are converted and a +20 / 0020 / 20 country prefix becomes a leading 0:
//   mobile    01[0125]XXXXXXXX
//   Cairo/Giza landline 02XXXXXXXX
//   other governorate landlines 0[3-9]XXXXXXX(X)
// Hotlines and free text are not accepted.
const EGYPTIAN_LOCAL_PHONE = /^(?:01[0125]\d{8}|02\d{8}|0[3-9]\d{7,8})$/;

export function toEgyptianLocalNumber(raw) {
  if (typeof raw !== 'string') return null;

  const stripped = toWesternDigits(raw).replace(/[\s\-.()[\]]/g, '');
  if (!/^\+?\d+$/.test(stripped)) return null;

  const digits = stripped.replace(/^\+/, '');

  if (stripped.startsWith('+')) {
    return digits.startsWith('20') ? `0${digits.slice(2)}` : null;
  }
  if (digits.startsWith('0020')) return `0${digits.slice(4)}`;
  if (!digits.startsWith('0') && digits.startsWith('20')) return `0${digits.slice(2)}`;
  return digits;
}

export function isValidEgyptianPhone(raw) {
  const local = toEgyptianLocalNumber(raw);
  return local !== null && EGYPTIAN_LOCAL_PHONE.test(local);
}

const trimmedText = (max) =>
  z.string().refine((value) => value.trim().length > 0 && value.trim().length <= max);

const phone = z
  .string()
  .refine((value) => value.trim().length > 0 && value.trim().length <= 30)
  .refine((value) => isValidEgyptianPhone(value.trim()));

const specialty = z.string().refine((item) => item.trim().length > 0 && item.trim().length <= 80);

const hospitalFields = {
  name: trimmedText(150),
  address: trimmedText(255),
  phone,
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  is_24h_emergency: z.boolean(),
  notes: z.string().nullable(),
  specialties: z.array(specialty),
};

export const createHospitalSchema = z.object({
  name: hospitalFields.name,
  address: hospitalFields.address,
  phone: hospitalFields.phone,
  latitude: hospitalFields.latitude,
  longitude: hospitalFields.longitude,
  is_24h_emergency: hospitalFields.is_24h_emergency.optional(),
  notes: hospitalFields.notes.optional(),
  specialties: hospitalFields.specialties.optional(),
});

export const updateHospitalSchema = z.object({
  name: hospitalFields.name.optional(),
  address: hospitalFields.address.optional(),
  phone: hospitalFields.phone.optional(),
  latitude: hospitalFields.latitude.optional(),
  longitude: hospitalFields.longitude.optional(),
  is_24h_emergency: hospitalFields.is_24h_emergency.optional(),
  notes: hospitalFields.notes.optional(),
  specialties: hospitalFields.specialties.optional(),
});

// Validates a create (or partial update) payload with Zod, keeping the route's
// single INVALID_HOSPITAL_DATA error. Specialties are trimmed and de-duplicated
// case-insensitively in place, as before.
export function validateHospitalData(data, { partial = false } = {}) {
  const schema = partial ? updateHospitalSchema : createHospitalSchema;

  if (!schema.safeParse(data).success) {
    throw invalidData();
  }

  if (Array.isArray(data.specialties)) {
    const seen = new Set();
    data.specialties = data.specialties
      .map((item) => item.trim())
      .filter((item) => {
        const key = item.toLowerCase();
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
  }

  if (partial && Object.keys(data).length === 0) {
    throw invalidData();
  }

  if (!partial && data.specialties === undefined) {
    data.specialties = [];
  }
}
