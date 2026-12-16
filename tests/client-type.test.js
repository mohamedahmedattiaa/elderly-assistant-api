import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

import { createJwtTokenProvider, verifyAccessToken } from '../src/infra/jwt.js';
import { createAuthService } from '../src/features/auth/auth-service.js';
import { createAuthController } from '../src/features/auth/auth-controller.js';
import { AppError } from '../src/middleware/error-handler.js';

const ACCESS = 'client-type-access-secret-123456';
const REFRESH = 'client-type-refresh-secret-123456';
const USER = { user_id: 'c1', role: 'family', phone: '+201000000001', name: 'Test' };

const provider = () => createJwtTokenProvider({ accessSecret: ACCESS, refreshSecret: REFRESH });

test('access token carries client_type and verifyAccessToken returns it', () => {
  for (const clientType of ['mobile', 'web']) {
    const token = provider().issueAccess({ ...USER, client_type: clientType });
    assert.equal(jwt.decode(token).client_type, clientType);
    assert.equal(verifyAccessToken(token, ACCESS).client_type, clientType);
  }
});

test('a legacy access token without the claim is read as mobile', () => {
  const token = provider().issueAccess(USER);
  assert.equal(Object.hasOwn(jwt.decode(token), 'client_type'), false);
  assert.equal(verifyAccessToken(token, ACCESS).client_type, 'mobile');
});

test('an unknown client_type claim makes the token invalid', () => {
  const token = jwt.sign({ sub: 'c1', role: 'family', type: 'access', client_type: 'tv' }, ACCESS);
  assert.throws(() => verifyAccessToken(token, ACCESS));
  assert.throws(() => provider().issueAccess({ ...USER, client_type: 'tv' }));
});

test('refresh tokens carry client_type; a legacy refresh token reads as mobile', () => {
  const tokens = provider();
  assert.equal(
    tokens.verifyRefresh(tokens.issueRefresh({ ...USER, client_type: 'web' })).client_type,
    'web'
  );
  assert.equal(tokens.verifyRefresh(tokens.issueRefresh(USER)).client_type, 'mobile');
});

function createHarness() {
  const saved = [];
  const repo = {
    async findByPhone() {
      return { ...USER, password_hash: 'h', is_verified: true };
    },
    async findById() {
      return { ...USER };
    },
    async markVerified() {},
    async touchCaregiverLastLogin() {},
  };
  const service = createAuthService({
    repo,
    sms: { send: async () => {} },
    hasher: { compare: async () => true, hash: async () => 'h' },
    tokens: provider(),
    otpStore: { verify: async () => true },
    refreshStore: {
      save: async (hash, value) => saved.push([hash, value]),
      consume: async () => ({ user_id: USER.user_id }),
    },
    withTransaction: async (fn) => fn({}),
  });
  return { service, saved };
}

test('login issues the requested client_type and defaults to mobile', async () => {
  const { service } = createHarness();
  const web = await service.login({ phone: USER.phone, password: 'x', client_type: 'web' });
  assert.equal(verifyAccessToken(web.access_token, ACCESS).client_type, 'web');
  const missing = await service.login({ phone: USER.phone, password: 'x' });
  assert.equal(verifyAccessToken(missing.access_token, ACCESS).client_type, 'mobile');
});

test('verify-otp honours client_type', async () => {
  const { service } = createHarness();
  const session = await service.verifyOtp({
    phone: USER.phone,
    code: '123456',
    client_type: 'web',
  });
  assert.equal(verifyAccessToken(session.access_token, ACCESS).client_type, 'web');
});

test('refresh preserves the session client_type', async () => {
  const { service } = createHarness();
  const login = await service.login({ phone: USER.phone, password: 'x', client_type: 'web' });
  const refreshed = await service.refresh({ refresh_token: login.refresh_token });
  assert.equal(verifyAccessToken(refreshed.access_token, ACCESS).client_type, 'web');
});

test('the login schema rejects an unknown client_type with 400 and accepts mobile/web/missing', async () => {
  const seen = [];
  const controller = createAuthController({
    login: async (data) => {
      seen.push(data);
      return {};
    },
  });
  const run = async (body) => {
    let error;
    await controller.login({ body }, { status: () => ({ json: () => {} }) }, (e) => {
      error = e;
    });
    return error;
  };
  for (const body of [
    { phone: 'p', password: 'x', client_type: 'mobile' },
    { phone: 'p', password: 'x', client_type: 'web' },
    { phone: 'p', password: 'x' },
  ]) {
    assert.equal(await run(body), undefined);
  }
  const bad = await run({ phone: 'p', password: 'x', client_type: 'desktop' });
  assert.ok(bad instanceof AppError);
  assert.equal(bad.status, 400);
  assert.equal(bad.code, 'VALIDATION_ERROR');
  assert.equal(seen.length, 3);
});
