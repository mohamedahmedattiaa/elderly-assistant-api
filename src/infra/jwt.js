import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

function requireSecret(explicit, envKey) {
  const secret = explicit || process.env[envKey];
  if (!secret) {
    throw new Error(`${envKey} is not configured`);
  }
  return secret;
}

export function verifyAccessToken(token, accessSecret) {
  const secret = requireSecret(accessSecret, 'JWT_SECRET');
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

export function createJwtTokenProvider({
  accessSecret,
  refreshSecret,
  accessExpiresIn = process.env.JWT_ACCESS_EXPIRES_IN || '15m',
  refreshExpiresIn = process.env.JWT_REFRESH_EXPIRES_IN || '30d',
} = {}) {
  return {
    issueAccess(user) {
      const secret = requireSecret(accessSecret, 'JWT_SECRET');
      return jwt.sign(
        { sub: user.user_id, role: user.role, phone: user.phone, type: 'access' },
        secret,
        { expiresIn: accessExpiresIn }
      );
    },
    issueRefresh(user) {
      const secret = requireSecret(refreshSecret, 'JWT_REFRESH_SECRET');
      return jwt.sign(
        {
          sub: user.user_id,
          role: user.role,
          type: 'refresh',
          jti: crypto.randomUUID(),
        },
        secret,
        { expiresIn: refreshExpiresIn }
      );
    },
    verifyRefresh(token) {
      const secret = requireSecret(refreshSecret, 'JWT_REFRESH_SECRET');
      const payload = jwt.verify(token, secret);
      if (!payload || payload.type !== 'refresh' || !payload.sub || !payload.role) {
        throw new Error('Invalid refresh token payload');
      }
      return payload;
    },
  };
}
