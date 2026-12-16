import { query } from '../infra/db.js';
import { assertUuid } from '../utils/validate.js';
import { AppError } from './error-handler.js';

export const ACCESS = Object.freeze({
  elder: Object.freeze({ allowPrivateData: true }),
  family: Object.freeze({ allowPrivateData: true }),
  admin: Object.freeze({ allowPrivateData: false }),
  system_admin: Object.freeze({ allowPrivateData: false }),
});

const PERMISSION_COLUMN_MAP = Object.freeze({
  read_only: null,
  can_view_medical_card: null,
  share_meds: 'share_meds',
  share_missed_meds: 'share_meds',
  share_sos: 'share_sos',
  share_sos_alerts: 'share_sos',
  share_location: 'share_location',
  caregiver_med_notifs: 'caregiver_med_notifs',
  caregiver_daily_summary: 'caregiver_daily_summary',
});

function forbidden(messageAr = 'ليس لديك صلاحية للوصول إلى هذه البيانات', messageEn = 'Forbidden') {
  return new AppError(403, 'FORBIDDEN', messageAr, messageEn);
}

export function requireRole(...allowedRoles) {
  const allowed = new Set(allowedRoles);
  return (req, _res, next) => {
    if (!req.user || !allowed.has(req.user.role)) {
      return next(
        forbidden('غير مصرح لدورك الحالي بتنفيذ هذا الإجراء', 'Role is not allowed for this route')
      );
    }
    return next();
  };
}

// Caregiver writes are allowed from the mobile app only. The client type comes
// from the signed token claim (self-declared at login), never from a request
// header or body. A token with no claim is a legacy mobile token.
export function requireMobileClientAuthorization(req, _res, next) {
  if (req.user?.role !== 'family') {
    return next();
  }

  const clientType = req.user.client_type;
  if (clientType === undefined || clientType === 'mobile') {
    return next();
  }

  return next(
    new AppError(
      403,
      'WEB_PORTAL_READ_ONLY',
      'بوابة الويب للقراءة فقط. استخدم تطبيق الهاتف المحمول لإجراء التعديلات',
      'The web portal is read-only; use the mobile app to make changes'
    )
  );
}

export function blockAdmin(req, _res, next) {
  const policy = ACCESS[req.user?.role];
  if (policy && !policy.allowPrivateData) {
    return next(
      forbidden(
        'لا يُسمح لمسؤول النظام بالوصول إلى البيانات الطبية أو المستشفيات الخاصة',
        'Administrators are blocked from private medical cards and hospitals'
      )
    );
  }
  return next();
}

async function defaultFindApprovedLink(elderId, caregiverId) {
  const { rows } = await query(
    `SELECT link_id, user_id, caregiver_id, consent_status,
            share_meds, share_sos, share_location,
            caregiver_med_notifs, caregiver_daily_summary
     FROM elder_caregiver_link
     WHERE user_id = $1 AND caregiver_id = $2 AND consent_status = 'approved'`,
    [elderId, caregiverId]
  );
  return rows[0] || null;
}

export function createRequireConsent({ findApprovedLink = defaultFindApprovedLink } = {}) {
  return function requireConsent(permission = 'read_only') {
    return async (req, _res, next) => {
      try {
        const user = req.user;
        if (!user) {
          return next(forbidden('يلزم تسجيل الدخول أولاً', 'Authentication required'));
        }

        const policy = ACCESS[user.role];
        if (!policy || !policy.allowPrivateData) {
          return next(
            forbidden(
              'لا يُسمح بالوصول إلى بيانات المسن الخاصة',
              'Access to private elder data is blocked'
            )
          );
        }

        const elderId =
          req.params?.elderId ||
          req.body?.elder_id ||
          req.normalizedQuery?.elder_id ||
          req.query?.elder_id;

        if (!elderId) {
          return next(
            new AppError(400, 'INVALID_REQUEST', 'معرف المسن مطلوب', 'Target elder_id is required')
          );
        }

        assertUuid(elderId, 'elder_id');

        if (user.role === 'elder') {
          if (user.user_id !== elderId) {
            return next(
              forbidden(
                'يمكنك الوصول إلى بياناتك الخاصة فقط',
                'Elders can only access their own data'
              )
            );
          }
          return next();
        }

        if (user.role === 'family') {
          const link = await findApprovedLink(elderId, user.user_id);
          if (!link) {
            return next(
              forbidden(
                'لا يوجد ربط موافق عليه مع هذا المسن',
                'No approved caregiver link found for this elder'
              )
            );
          }

          if (permission) {
            if (!Object.hasOwn(PERMISSION_COLUMN_MAP, permission)) {
              return next(
                forbidden('صلاحية غير معروفة', `Unknown consent permission: ${permission}`)
              );
            }
            const col = PERMISSION_COLUMN_MAP[permission];
            if (col !== null && !link[col]) {
              return next(
                forbidden(
                  'لم يمنح المسن صلاحية الوصول لهذا القسم',
                  `Elder has not granted ${permission} permission`
                )
              );
            }
          }

          req.consentLink = link;
          return next();
        }

        return next(forbidden());
      } catch (err) {
        return next(err);
      }
    };
  };
}

export const requireConsent = createRequireConsent();
