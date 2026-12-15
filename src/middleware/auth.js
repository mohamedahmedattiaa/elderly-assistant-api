import { verifyAccessToken } from '../infra/jwt.js';
import { AppError } from './error-handler.js';

export { verifyAccessToken };

function extractBearerToken(req) {
  const header = req.get('Authorization');
  if (!header || !header.startsWith('Bearer ')) {
    return null;
  }
  const token = header.slice(7).trim();
  return token || null;
}

export function createRequireAuth({ verifyToken = verifyAccessToken } = {}) {
  return (req, _res, next) => {
    const token = extractBearerToken(req);
    if (!token) {
      return next(
        new AppError(
          401,
          'UNAUTHORIZED',
          'يلزم تسجيل الدخول للوصول إلى هذا المسار',
          'Authentication token is missing'
        )
      );
    }

    try {
      req.user = verifyToken(token);
      return next();
    } catch {
      return next(
        new AppError(
          401,
          'UNAUTHORIZED',
          'رمز الدخول غير صالح أو منتهي الصلاحية',
          'Authentication token is invalid or expired'
        )
      );
    }
  };
}

export function createOptionalAuth({ verifyToken = verifyAccessToken } = {}) {
  return (req, _res, next) => {
    const token = extractBearerToken(req);
    if (!token) {
      return next();
    }

    try {
      req.user = verifyToken(token);
    } catch {
      req.user = undefined;
    }
    return next();
  };
}

export const requireAuth = createRequireAuth();
export const optionalAuth = createOptionalAuth();
