import { AppError } from './error-handler.js';

const ARABIC_INDIC_ZERO = 0x0660;
const EASTERN_ARABIC_ZERO = 0x06f0;
const EGYPT_E164_REGEX = /^\+201[0125]\d{8}$/;

export function toWesternDigits(input) {
  if (typeof input !== 'string') return input;

  return input.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (char) => {
    const code = char.charCodeAt(0);
    if (code >= ARABIC_INDIC_ZERO && code <= ARABIC_INDIC_ZERO + 9) {
      return String(code - ARABIC_INDIC_ZERO);
    }
    return String(code - EASTERN_ARABIC_ZERO);
  });
}

export function normalizePhoneToE164(rawPhone) {
  if (typeof rawPhone !== 'string' || !rawPhone.trim()) {
    throw new AppError(
      400,
      'INVALID_PHONE',
      'رقم الهاتف غير صالح',
      'Phone number must be a valid Egyptian E.164 number (+201XXXXXXXXX)'
    );
  }

  let cleaned = toWesternDigits(rawPhone)
    .trim()
    .replace(/[\s\-().]/g, '');

  if (cleaned.startsWith('0020')) {
    cleaned = `+20${cleaned.slice(4)}`;
  } else if (cleaned.startsWith('20') && !cleaned.startsWith('+')) {
    cleaned = `+${cleaned}`;
  } else if (cleaned.startsWith('01')) {
    cleaned = `+20${cleaned.slice(1)}`;
  }

  if (!EGYPT_E164_REGEX.test(cleaned)) {
    throw new AppError(
      400,
      'INVALID_PHONE',
      'رقم الهاتف غير صالح، يرجى إدخال رقم مصري صحيح',
      'Invalid phone number; expected Egyptian mobile format (+201XXXXXXXXX)'
    );
  }

  return cleaned;
}

export function normalizePhoneMiddleware(fields = ['phone', 'companion_phone', 'doctor_phone']) {
  return (req, _res, next) => {
    try {
      if (req.body && typeof req.body === 'object') {
        for (const field of fields) {
          const val = req.body[field];
          if (typeof val === 'string' && val.trim() !== '') {
            req.body[field] = normalizePhoneToE164(val);
          }
        }
      }

      const queryObj = req.query;
      if (queryObj && typeof queryObj === 'object') {
        const normalizedQuery = { ...queryObj };
        for (const field of fields) {
          const val = queryObj[field];
          if (typeof val === 'string' && val.trim() !== '') {
            normalizedQuery[field] = normalizePhoneToE164(val);
          }
        }
        req.normalizedQuery = normalizedQuery;
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}
