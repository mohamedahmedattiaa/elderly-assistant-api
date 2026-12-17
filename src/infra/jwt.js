import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

export const CLIENT_TYPES = Object.freeze(['mobile', 'web']);
export const DEFAULT_CLIENT_TYPE = 'mobile';

// A token without the claim is a legacy token and is treated as mobile. Any
// other value that is not a known client type is invalid.
function resolveClientType(value) {
  if (value === undefined || value === null) return DEFAULT_CLIENT_TYPE;
  if (CLIENT_TYPES.includes(value)) return value;
  throw new Error('Invalid client_type claim');
}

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
    // Self-declared at login; it does not prove the physical device type.
    client_type: resolveClientType(payload.client_type),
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
      const claims = { sub: user.user_id, role: user.role, phone: user.phone, type: 'access' };
      if (user.client_type !== undefined) claims.client_type = resolveClientType(user.client_type);
      return jwt.sign(claims, secret, { expiresIn: accessExpiresIn });
    },
    issueRefresh(user) {
      const secret = requireSecret(refreshSecret, 'JWT_REFRESH_SECRET');
      const claims = {
        sub: user.user_id,
        role: user.role,
        type: 'refresh',
        jti: crypto.randomUUID(),
      };
      if (user.client_type !== undefined) claims.client_type = resolveClientType(user.client_type);
      return jwt.sign(claims, secret, { expiresIn: refreshExpiresIn });
    },
    verifyRefresh(token) {
      const secret = requireSecret(refreshSecret, 'JWT_REFRESH_SECRET');
      const payload = jwt.verify(token, secret);
      if (!payload || payload.type !== 'refresh' || !payload.sub || !payload.role) {
        throw new Error('Invalid refresh token payload');
      }
      return { ...payload, client_type: resolveClientType(payload.client_type) };
    },
  };
}
