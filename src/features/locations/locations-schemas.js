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

const homeLatitude = z.number().finite().min(-90).max(90);
const homeLongitude = z.number().finite().min(-180).max(180);

const homeError = (code, messageAr, messageEn) => new AppError(400, code, messageAr, messageEn);

// PUT /api/elders/:elderId/home-address. A partial update: any subset of the
// three fields may be sent; an omitted field is left untouched and an explicit
// null clears it (as the contract has always allowed). Latitude and longitude
// are only meaningful as a pair, so they must be sent together.
export function parseHomeAddressInput(body) {
  const input = body && typeof body === 'object' ? body : {};
  const { home_address: address, home_latitude: lat, home_longitude: lng } = input;
  const has = (key) => Object.hasOwn(input, key) && input[key] !== undefined;

  if (!has('home_address') && !has('home_latitude') && !has('home_longitude')) {
    throw homeError(
      'NO_FIELDS_TO_UPDATE',
      'لا توجد بيانات لتحديثها',
      'Send at least one of home_address, home_latitude, home_longitude'
    );
  }

  if (
    has('home_address') &&
    address !== null &&
    (typeof address !== 'string' || address.length > 255)
  ) {
    throw homeError('INVALID_HOME_ADDRESS', 'عنوان المنزل غير صالح', 'Invalid home address');
  }

  if (has('home_latitude') && lat !== null && !homeLatitude.safeParse(lat).success) {
    throw homeError('INVALID_HOME_LATITUDE', 'خط عرض المنزل غير صالح', 'Invalid home latitude');
  }

  if (has('home_longitude') && lng !== null && !homeLongitude.safeParse(lng).success) {
    throw homeError('INVALID_HOME_LONGITUDE', 'خط طول المنزل غير صالح', 'Invalid home longitude');
  }

  if (has('home_latitude') !== has('home_longitude')) {
    throw homeError(
      'INVALID_HOME_COORDINATES',
      'يجب إرسال خط العرض وخط الطول معًا',
      'home_latitude and home_longitude must be sent together'
    );
  }

  const update = {};
  if (has('home_address')) update.home_address = address;
  if (has('home_latitude')) {
    update.home_latitude = lat;
    update.home_longitude = lng;
  }
  return update;
}

// Returns { lat, lng, context, databaseContext } or throws INVALID_LOCATION_DATA.
export function parseLocationInput(body) {
  const parsed = locationSchema.safeParse(body ?? {});

  if (!parsed.success) {
    throw locationError(400, 'INVALID_LOCATION_DATA', 'Invalid location data');
  }

  const { lat, lng, context } = parsed.data;
  return { lat, lng, context, databaseContext: CONTEXT_MAPPING[context] };
}
