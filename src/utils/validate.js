import { AppError } from '../middleware/error-handler.js';

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function assertUuid(value, fieldName = 'id') {
  if (!isValidUuid(value)) {
    throw new AppError(
      400,
      'INVALID_REQUEST',
      'المعرف المدخل غير صالح',
      `${fieldName} must be a valid UUID`
    );
  }
  return value;
}

export function validate(schema, payload) {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
      .join('; ');
    throw new AppError(400, 'VALIDATION_ERROR', 'البيانات المدخلة غير صالحة', details);
  }
  return parsed.data;
}
