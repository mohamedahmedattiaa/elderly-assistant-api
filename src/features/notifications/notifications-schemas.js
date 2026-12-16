import { AppError } from '../../middleware/error-handler.js';
import { UUID_REGEX } from '../../utils/validate.js';

export const CATEGORY_TYPES = Object.freeze({
  all: null,
  meds: ['med', 'stock'],
  sos: ['sos'],
  daily: ['day', 'reassure'],
});

const ERROR_MESSAGES_AR = {
  INVALID_ELDER_ID: 'معرّف المسن غير صالح',
  FORBIDDEN: 'ليس لديك صلاحية للوصول إلى هذه البيانات',
  CAREGIVER_NOTIFICATION_WRITE_NOT_PERMITTED: 'يمكن للمسن فقط تعليم الإشعارات كمقروءة',
  INVALID_CATEGORY: 'فئة الإشعارات غير صالحة',
};

export const notificationError = (status, code, messageEn) =>
  new AppError(status, code, ERROR_MESSAGES_AR[code] || 'الطلب غير صالح', messageEn);

export const isUuid = (value) => UUID_REGEX.test(value || '');

export function parseCategory(value) {
  const category = value || 'all';

  if (!Object.hasOwn(CATEGORY_TYPES, category)) {
    throw notificationError(400, 'INVALID_CATEGORY', 'Invalid notification category');
  }

  return category;
}
