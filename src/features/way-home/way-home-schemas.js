import { AppError } from '../../middleware/error-handler.js';
import { UUID_REGEX } from '../../utils/validate.js';

const MESSAGES_AR = {
  INVALID_COORDINATES: 'إحداثيات الموقع غير صالحة',
  FORBIDDEN: 'ليس لديك صلاحية لتنفيذ هذا الإجراء',
  INVALID_ELDER_ID: 'معرّف المسن غير صالح',
  INVALID_TRAVEL_MODE: 'وسيلة التنقل يجب أن تكون سيرًا أو بالسيارة',
};

export function wayHomeError(status, code, messageEn) {
  return new AppError(status, code, MESSAGES_AR[code] || 'الطلب غير صالح', messageEn);
}

export const isUuid = (value) => UUID_REGEX.test(value || '');

// Feature-local on purpose: unlike the hospital filter, a missing or empty value
// is an error here, and the message names the offending field.
export function parseCoordinate(value, name, min, max) {
  if (value === undefined || value === '' || !Number.isFinite(Number(value))) {
    throw wayHomeError(400, 'INVALID_COORDINATES', `${name} is required and must be numeric`);
  }

  const number = Number(value);

  if (number < min || number > max) {
    throw wayHomeError(400, 'INVALID_COORDINATES', `${name} is out of range`);
  }

  return number;
}

export const TRAVEL_MODES = Object.freeze(['walking', 'driving']);
