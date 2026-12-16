// Test-only token fixtures. Tokens are signed server-side with the same secret
// and algorithm as the real provider, so a claim is only ever read from inside a
// valid signature. No request header or body field is ever trusted.
import jwt from 'jsonwebtoken';

export const TEST_ACCESS_SECRET = 'demo3-fixture-access-secret-123456';
export const TEST_REFRESH_SECRET = 'demo3-fixture-refresh-secret-123456';

export const ELDER = '10000000-0000-4000-8000-000000000001';
export const OTHER_ELDER = '10000000-0000-4000-8000-000000000002';
export const CAREGIVER = '20000000-0000-4000-8000-000000000001';
export const ADMIN = '30000000-0000-4000-8000-000000000001';
export const THING = '40000000-0000-4000-8000-000000000001';

// A signed access token. `clientType` is embedded as a signed `client_type`
// claim; leave it undefined for a legacy token that has no claim at all.
export function signAccessFixture({ userId, role, clientType, secret = TEST_ACCESS_SECRET }) {
  const claims = { sub: userId, role, phone: '+201000000001', type: 'access' };
  if (clientType !== undefined) claims.client_type = clientType;
  return jwt.sign(claims, secret, { expiresIn: '15m' });
}

export const FAMILY_FIXTURES = Object.freeze({
  'family-web': { userId: CAREGIVER, role: 'family', clientType: 'web' },
  'family-mobile': { userId: CAREGIVER, role: 'family', clientType: 'mobile' },
  'family-legacy': { userId: CAREGIVER, role: 'family' },
  // Same legacy token; the forged request headers and body fields are added by
  // the caller. It exists to prove they never change the outcome.
  'family-forged': { userId: CAREGIVER, role: 'family' },
});

export const FORGED_HEADERS = Object.freeze({
  'X-Client-Type': 'mobile',
  'X-Client': 'flutter',
  'X-Mobile-Client': 'true',
  'X-Platform': 'android',
  'X-App-Version': '1.0.0',
  'X-Requested-With': 'com.rafiq.mobile',
  'User-Agent': 'Dart/3.3 (dart:io)',
  Origin: 'app://rafiq-mobile',
});
