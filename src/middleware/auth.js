import jwt from 'jsonwebtoken';
import { AppError } from './error-handler.js';

const DEV_JWT_SECRET = 'dev-local-access-secret';

export function getAccessSecret() {
  return process.env.JWT_SECRET || DEV_JWT_SECRET;
}

export function verifyAccessToken(token, secret = getAccessSecret()) {
  const payload = jwt.verify(token, secret);
  if (!payload || payload.type !== 'access' || !payload.sub || !payload.role) {
    throw new Error('Invalid access token payload');
  }
  return {
    user_id: payload.sub,
    role: payload.role,
    phone: payload.phone || null,
  };
}

export function createRequireAuth({ verifyToken = verifyAccessToken } = {}) {
  return (req, _res, next) => {
    const header = req.get('Authorization');
    if (!header || !header.startsWith('Bearer ')) {
      return next(
        new AppError(
          401,
          'UNAUTHORIZED',
          'يلزم تسجيل الدخول للوصول إلى هذا المسار',
          'Authentication token is missing'
        )
      );
    }

    const token = header.slice(7).trim();
    if (!token) {
      return next(
        new AppError(401, 'UNAUTHORIZED', 'رمز الدخول غير صالح', 'Authentication token is empty')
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

export const requireAuth = createRequireAuth();
