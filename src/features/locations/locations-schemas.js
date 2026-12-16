import { z } from 'zod';

import { AppError } from '../../middleware/error-handler.js';
import { UUID_REGEX } from '../../utils/validate.js';

// API context -> location_log.context column value.
export const CONTEXT_MAPPING = Object.freeze({
  hospital_search: 'hosp',
  way_home: 'way_home',
  sos: 'sos',
});

const ERROR_MESSAGES_AR = {
  INVALID_USER_ID: 'معرّف المسن غير صالح',
  FORBIDDEN: 'ليس لديك صلاحية لتنفيذ هذا الإجراء',
  INVALID_LOCATION_DATA: 'بيانات الموقع غير صالحة',
  ELDER_NOT_FOUND: 'المسن غير موجود',
};

export const locationError = (status, code, messageEn) =>
  new AppError(status, code, ERROR_MESSAGES_AR[code] || 'الطلب غير صالح', messageEn);

export const isUuid = (value) => UUID_REGEX.test(value || '');

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  context: z.enum(Object.keys(CONTEXT_MAPPING)),
});

// Returns { lat, lng, context, databaseContext } or throws INVALID_LOCATION_DATA.
export function parseLocationInput(body) {
  const parsed = locationSchema.safeParse(body ?? {});

  if (!parsed.success) {
    throw locationError(400, 'INVALID_LOCATION_DATA', 'Invalid location data');
  }

  const { lat, lng, context } = parsed.data;
  return { lat, lng, context, databaseContext: CONTEXT_MAPPING[context] };
}
