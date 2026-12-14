import { query } from '../infra/db.js';
import { AppError } from './error-handler.js';

export const ACCESS = Object.freeze({
  elder: Object.freeze({ ownData: 'read_write', privateMedical: true }),
  family: Object.freeze({
    ownData: 'none',
    linkedElder: 'per_permissions',
    privateMedical: 'per_permissions',
  }),
  admin: Object.freeze({ privateData: 'blocked', privateMedical: false }),
  system_admin: Object.freeze({ privateData: 'blocked', privateMedical: false }),
});

const PERMISSION_COLUMN_MAP = Object.freeze({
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

export function blockAdmin(req, _res, next) {
  const policy = ACCESS[req.user?.role];
  if (policy?.privateData === 'blocked') {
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
        if (!policy || policy.privateData === 'blocked') {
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

          if (permission && permission !== 'read_only' && permission !== 'can_view_medical_card') {
            const col = PERMISSION_COLUMN_MAP[permission];
            if (!col || !link[col]) {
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
