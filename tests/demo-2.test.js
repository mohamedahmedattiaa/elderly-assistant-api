import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { withTransaction } from '../src/infra/db.js';
import { EVENTS } from '../src/infra/events.js';
import { createJwtTokenProvider, verifyAccessToken } from '../src/infra/jwt.js';
import { createRedisOtpStore } from '../src/infra/otp-store.js';
import { createRedisRefreshStore } from '../src/infra/refresh-store.js';
import { createSmsProvider } from '../src/infra/sms.js';
import { createSocketGateway, resolveUserRoom } from '../src/infra/socket.js';
import { createOptionalAuth, createRequireAuth } from '../src/middleware/auth.js';
import { blockAdmin, createRequireConsent, requireRole } from '../src/middleware/rbac.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { createAuthService } from '../src/features/auth/auth-service.js';
import { createAuthRouter } from '../src/features/auth/auth-routes.js';
import { ensureEmergencyContact } from '../src/features/family/family-repository.js';
import { createFamilyService } from '../src/features/family/family-service.js';
import { createFamilyRouter } from '../src/features/family/family-routes.js';

function createInMemoryIdemStore() {
  const map = new Map();
  return {
    async acquireLock(key, value) {
      if (map.has(key)) return false;
      map.set(key, value);
      return true;
    },
    async get(key) {
      return map.get(key) ?? null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    async del(key) {
      map.delete(key);
    },
  };
}

function createFakeRedisClient() {
  const kv = new Map();
  const sets = new Map();
  return {
    status: 'ready',
    async connect() {},
    async get(k) {
      return kv.has(k) ? kv.get(k) : null;
    },
    async getdel(k) {
      if (!kv.has(k)) return null;
      const val = kv.get(k);
      kv.delete(k);
      return val;
    },
    async set(k, v) {
      kv.set(k, String(v));
      return 'OK';
    },
    async del(...ks) {
      let n = 0;
      for (const k of ks) {
        if (kv.delete(k)) n += 1;
        sets.delete(k);
      }
      return n;
    },
    async incr(k) {
      const next = Number(kv.get(k) || 0) + 1;
      kv.set(k, String(next));
      return next;
    },
    async expire() {
      return 1;
    },
    async sadd(k, v) {
      if (!sets.has(k)) sets.set(k, new Set());
      sets.get(k).add(v);
      return 1;
    },
    async srem(k, v) {
      if (sets.has(k)) sets.get(k).delete(v);
      return 1;
    },
    async smembers(k) {
      return sets.has(k) ? [...sets.get(k)] : [];
    },
  };
}

function createFakeAuthDeps() {
  const users = new Map();
  const otps = new Map();
  const resetTokens = new Map();
  const refreshHashes = new Map();
  const sentSms = [];
  const accessSecret = 'test-access-secret-123456';

  const tokens = createJwtTokenProvider({
    accessSecret,
    refreshSecret: 'test-refresh-secret-123456',
    accessExpiresIn: '15m',
    refreshExpiresIn: '7d',
  });

  const stripPassword = (u) => {
    const copy = { ...u };
    delete copy.password_hash;
    return copy;
  };

  const repo = {
    async findByPhone(phone, role) {
      for (const u of users.values()) {
        if (u.phone === phone && (!role || u.role === role)) {
          return { ...u };
        }
      }
      return null;
    },
    async findById(id, role) {
      const u = users.get(id);
      if (!u || (role && u.role !== role)) return null;
      return stripPassword(u);
    },
    async createElder({ name, phone, passwordHash, pairingCode }) {
      const user = {
        user_id: crypto.randomUUID(),
        name,
        phone,
        password_hash: passwordHash,
        pairing_code: pairingCode,
        home_address: null,
        role: 'elder',
        is_verified: false,
      };
      users.set(user.user_id, user);
      return stripPassword(user);
    },
    async createCaregiverWithAccount({ name, phone, passwordHash }) {
      const user = {
        user_id: crypto.randomUUID(),
        name,
        phone,
        password_hash: passwordHash,
        pairing_code: null,
        home_address: null,
        role: 'family',
        is_verified: false,
      };
      users.set(user.user_id, user);
      return stripPassword(user);
    },
    async markVerified(userId) {
      const u = users.get(userId);
      if (u) u.is_verified = true;
    },
    async updatePasswordHash(userId, _role, passwordHash) {
      const u = users.get(userId);
      if (u) u.password_hash = passwordHash;
    },
  };

  const otpStore = {
    async assertRateLimit() {},
    async create(phone, purpose) {
      const code = '123456';
      otps.set(`${purpose}:${phone}`, code);
      return code;
    },
    async verify(phone, code, purpose) {
      const key = `${purpose}:${phone}`;
      if (otps.get(key) !== code) return false;
      otps.delete(key);
      return true;
    },
    async createResetToken(phone) {
      const tok = crypto.randomBytes(16).toString('hex');
      resetTokens.set(tok, phone);
      return tok;
    },
    async consumeResetToken(phone, tok) {
      if (resetTokens.get(tok) !== phone) return false;
      resetTokens.delete(tok);
      return true;
    },
  };

  const refreshStore = {
    async save(hash, meta) {
      refreshHashes.set(hash, meta);
    },
    async consume(hash) {
      const meta = refreshHashes.get(hash) || null;
      refreshHashes.delete(hash);
      return meta;
    },
    async revoke(hash) {
      refreshHashes.delete(hash);
    },
    async revokeAllForUser(userId) {
      for (const [k, v] of refreshHashes.entries()) {
        if (v.user_id === userId) refreshHashes.delete(k);
      }
    },
  };

  const service = createAuthService({
    repo,
    sms: {
      async send(phone, text) {
        sentSms.push({ phone, text });
      },
    },
    hasher: {
      hash: (p) => bcrypt.hash(p, 4),
      compare: (p, h) => bcrypt.compare(p, h),
    },
    tokens,
    otpStore,
    refreshStore,
    withTransaction: async (fn) => fn({}),
  });

  return { service, sentSms, refreshHashes, tokens, accessSecret };
}

describe('DEMO-2: Auth endpoints (7 flows, verification gate, Bearer logout, rotation)', () => {
  it('completes register, blocks unverified login, verify-otp, login, refresh, Bearer logout & reset', async () => {
    const { service, sentSms, refreshHashes, accessSecret } = createFakeAuthDeps();
    const app = createApp({
      authRouter: createAuthRouter({
        service,
        optionalAuthMiddleware: createOptionalAuth({
          verifyToken: (t) => verifyAccessToken(t, accessSecret),
        }),
      }),
    });
    const server = app.listen(0, '127.0.0.1');

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      const adminReg = await fetch(`${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Bad Admin',
          phone: '01001112222',
          password: 'Password@123',
          role: 'admin',
        }),
      });
      assert.equal(adminReg.status, 400);

      const regRes = await fetch(`${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          full_name: 'Nadia Test',
          phone: '٠١٠٠١٢٣٤٥٦٧',
          password: 'Password@123',
          role: 'elder',
        }),
      });
      assert.equal(regRes.status, 201);
      const regBody = await regRes.json();
      assert.equal(regBody.phone, '+201001234567');
      assert.match(regBody.pairing_code, /^\d{6}$/);
      assert.equal(regBody.otp_sent, true);
      assert.equal('password_hash' in regBody, false);
      assert.equal(sentSms.length, 1);

      const unverifiedLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '01001234567', password: 'Password@123' }),
      });
      assert.equal(unverifiedLogin.status, 403);
      assert.equal((await unverifiedLogin.json()).error.code, 'PHONE_NOT_VERIFIED');

      const verifyRes = await fetch(`${base}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '01001234567', code: '123456', purpose: 'register' }),
      });
      assert.equal(verifyRes.status, 200);
      const verifyBody = await verifyRes.json();
      assert.ok(verifyBody.access_token);
      assert.ok(verifyBody.refresh_token);
      assert.equal(verifyBody.phone, '+201001234567');
      assert.equal(verifyBody.role, 'elder');
      assert.match(verifyBody.pairing_code, /^\d{6}$/);
      assert.equal('password_hash' in verifyBody, false);
      assert.equal(refreshHashes.has(verifyBody.refresh_token), false);

      const badUserLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '01099999999', password: 'Password@123' }),
      });
      const badPassLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '01001234567', password: 'WrongPassword' }),
      });
      assert.equal(badUserLogin.status, 401);
      assert.equal(badPassLogin.status, 401);
      assert.deepEqual(await badUserLogin.json(), await badPassLogin.json());

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '01001234567', password: 'Password@123' }),
      });
      assert.equal(loginRes.status, 200);
      const loginBody = await loginRes.json();
      assert.equal('password_hash' in loginBody, false);

      const refreshRes = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: loginBody.refresh_token }),
      });
      assert.equal(refreshRes.status, 200);
      const refreshBody = await refreshRes.json();
      assert.notEqual(refreshBody.refresh_token, loginBody.refresh_token);

      const reuseOldRefresh = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: loginBody.refresh_token }),
      });
      assert.equal(reuseOldRefresh.status, 401);

      const bearerLogout = await fetch(`${base}/api/auth/logout`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${refreshBody.access_token}`,
        },
        body: JSON.stringify({}),
      });
      assert.equal(bearerLogout.status, 200);

      const afterLogoutRefresh = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshBody.refresh_token }),
      });
      assert.equal(afterLogoutRefresh.status, 401);

      const forgotRes = await fetch(`${base}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '01001234567' }),
      });
      assert.equal(forgotRes.status, 200);

      const resetRes = await fetch(`${base}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          phone: '01001234567',
          code: '123456',
          new_password: 'NewPassword@999',
        }),
      });
      assert.equal(resetRes.status, 200);

      const newPassLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '01001234567', password: 'NewPassword@999' }),
      });
      assert.equal(newPassLogin.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('maps concurrent phone unique collision to 409 without retrying pairing_code', async () => {
    let createCalls = 0;
    const service = createAuthService({
      repo: {
        async findByPhone() {
          return null;
        },
        async createElder() {
          createCalls += 1;
          const err = new Error('duplicate key');
          err.code = '23505';
          err.constraint = 'elder_user_phone_key';
          throw err;
        },
      },
      sms: { async send() {} },
      hasher: { hash: async () => 'hashed', compare: async () => false },
      tokens: createJwtTokenProvider({
        accessSecret: 'secret-1234567890123456',
        refreshSecret: 'refresh-1234567890123456',
      }),
      otpStore: { async assertRateLimit() {}, async create() {} },
      refreshStore: { async save() {} },
      withTransaction: async (fn) => fn({}),
    });

    await assert.rejects(
      () =>
        service.register({
          name: 'Race Elder',
          phone: '+201001234567',
          password: 'Password@123',
          role: 'elder',
        }),
      (err) => err.status === 409 && err.code === 'PHONE_ALREADY_REGISTERED'
    );
    assert.equal(createCalls, 1);
  });

  it('enforces OTP brute-force limit (5 wrong attempts) and atomic refresh getdel', async () => {
    const fakeRedis = createFakeRedisClient();
    const otpStore = createRedisOtpStore(fakeRedis, { maxAttempts: 5 });
    const refreshStore = createRedisRefreshStore(fakeRedis);

    const code = await otpStore.create('+201001234567', 'register');
    for (let i = 0; i < 5; i += 1) {
      const ok = await otpStore.verify('+201001234567', '000000', 'register');
      assert.equal(ok, false);
    }
    assert.equal(await otpStore.verify('+201001234567', code, 'register'), false);

    await refreshStore.save('hash-1', { user_id: 'u1', role: 'elder' });
    const [first, second] = await Promise.all([
      refreshStore.consume('hash-1'),
      refreshStore.consume('hash-1'),
    ]);
    assert.equal(Boolean(first) !== Boolean(second), true);
  });

  it('guards dev_otp behind DEMO_RETURN_OTP (false omits, true returns 6-digit code cleanly)', async () => {
    const existingPhone = '+201001234567';
    const makeDeps = () => ({
      repo: {
        async findByPhone(phone) {
          return phone === existingPhone
            ? { user_id: 'u1', role: 'elder', phone: existingPhone }
            : null;
        },
        async createElder() {
          return {
            user_id: 'u2',
            role: 'elder',
            phone: '+201009998877',
            pairing_code: '654321',
          };
        },
      },
      sms: { async send() {} },
      hasher: { hash: async () => 'hashed', compare: async () => false },
      tokens: createJwtTokenProvider({
        accessSecret: 'secret-1234567890123456',
        refreshSecret: 'refresh-1234567890123456',
      }),
      otpStore: {
        async assertRateLimit() {},
        async create() {
          return '482910';
        },
      },
      refreshStore: { async save() {} },
      withTransaction: async (fn) => fn({}),
    });

    const hiddenService = createAuthService(makeDeps());
    const hiddenReg = await hiddenService.register({
      name: 'Hidden',
      phone: '+201009998877',
      password: 'Password@123',
      role: 'elder',
    });
    assert.equal('dev_otp' in hiddenReg, false);

    const hiddenForgot = await hiddenService.forgotPassword({ phone: existingPhone });
    assert.equal('dev_otp' in hiddenForgot, false);

    const demoService = createAuthService({ ...makeDeps(), demoReturnOtp: true });
    const demoReg = await demoService.register({
      name: 'Demo',
      phone: '+201009998877',
      password: 'Password@123',
      role: 'elder',
    });
    assert.equal(demoReg.dev_otp, '482910');

    const demoForgotExisting = await demoService.forgotPassword({ phone: existingPhone });
    assert.equal(demoForgotExisting.dev_otp, '482910');

    const demoForgotMissing = await demoService.forgotPassword({ phone: '+201555000111' });
    assert.equal('dev_otp' in demoForgotMissing, false);

    const baseEnv = {
      DATABASE_URL: 'postgresql://rafiq:pass@localhost:5432/rafiq_demo',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-access-secret-123456',
      JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
    };
    assert.equal(parseEnv(baseEnv).DEMO_RETURN_OTP, false);
    assert.equal(parseEnv({ ...baseEnv, DEMO_RETURN_OTP: 'true' }).DEMO_RETURN_OTP, true);
  });
});

describe('DEMO-2: Family linking atomic approval, rollback, slot reuse & Arabic codes', () => {
  it('commits link + emergency contact in one transaction and emits after COMMIT', async () => {
    const timeline = [];
    const fakePool = {
      async connect() {
        return {
          async query(q) {
            timeline.push(q);
          },
          release() {
            timeline.push('RELEASE');
          },
        };
      },
    };

    const elderId = crypto.randomUUID();
    const caregiverId = crypto.randomUUID();
    const requestId = crypto.randomUUID();

    const service = createFamilyService({
      repo: {
        async lockPendingLink(_client, reqId, elId) {
          timeline.push('LOCK');
          return {
            link_id: reqId,
            user_id: elId,
            caregiver_id: caregiverId,
            relation_to_elder: 'Daughter',
          };
        },
        async updateLinkStatus(_client, linkId, status) {
          timeline.push('UPDATE_LINK');
          return {
            link_id: linkId,
            user_id: elderId,
            caregiver_id: caregiverId,
            consent_status: status,
          };
        },
        async findCaregiverById() {
          return { caregiver_id: caregiverId, name: 'Fatima', phone: '+201000000002' };
        },
        async ensureEmergencyContact() {
          timeline.push('ADD_CONTACT');
          return { contact_id: crypto.randomUUID(), priority_order: 1 };
        },
      },
      socket: {
        toCaregiver(cgId, event, payload) {
          timeline.push(`EMIT:${event}:${cgId}:${payload.status}`);
        },
      },
      withTransaction: (fn) => withTransaction(fn, fakePool),
    });

    const out = await service.respondToLinkRequest({
      elderId,
      requestId,
      status: 'approved',
    });

    assert.equal(out.status, 'approved');
    assert.equal(out.emergency_contact_added, true);
    assert.deepEqual(timeline, [
      'BEGIN',
      'LOCK',
      'UPDATE_LINK',
      'ADD_CONTACT',
      'COMMIT',
      'RELEASE',
      `EMIT:${EVENTS.LINK_REQUEST_UPDATED}:${caregiverId}:approved`,
    ]);
  });

  it('rolls back entire transaction and does NOT emit socket event if emergency contact insert fails', async () => {
    const timeline = [];
    const fakePool = {
      async connect() {
        return {
          async query(q) {
            timeline.push(q);
          },
          release() {
            timeline.push('RELEASE');
          },
        };
      },
    };

    const service = createFamilyService({
      repo: {
        async lockPendingLink(_client, reqId, elId) {
          timeline.push('LOCK');
          return {
            link_id: reqId,
            user_id: elId,
            caregiver_id: crypto.randomUUID(),
            relation_to_elder: 'Son',
          };
        },
        async updateLinkStatus(_client, linkId, status) {
          timeline.push('UPDATE_LINK');
          return { link_id: linkId, consent_status: status };
        },
        async findCaregiverById() {
          return { name: 'Tarek', phone: '+201000000003' };
        },
        async ensureEmergencyContact() {
          timeline.push('ADD_CONTACT_FAIL');
          throw new Error('db constraint failed');
        },
      },
      socket: {
        toCaregiver() {
          timeline.push('SHOULD_NOT_EMIT');
        },
      },
      withTransaction: (fn) => withTransaction(fn, fakePool),
    });

    await assert.rejects(
      () =>
        service.respondToLinkRequest({
          elderId: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
          status: 'approved',
        }),
      /db constraint failed/
    );

    assert.deepEqual(timeline, [
      'BEGIN',
      'LOCK',
      'UPDATE_LINK',
      'ADD_CONTACT_FAIL',
      'ROLLBACK',
      'RELEASE',
    ]);
  });

  it('reuses lowest freed priority slot (1,3 -> 2), accepts Arabic pairing codes, and requires caregiver_id on elder permission update', async () => {
    let insertedPriority = null;
    const fakeClient = {
      async query(sql, params) {
        if (sql.includes('WHERE user_id = $1 AND caregiver_id = $2')) {
          return { rows: [] };
        }
        if (sql.includes('SELECT priority_order')) {
          return { rows: [{ priority_order: 1 }, { priority_order: 3 }] };
        }
        if (sql.includes('INSERT INTO emergency_contact')) {
          insertedPriority = params[2];
          return { rows: [{ contact_id: 'c-new', priority_order: insertedPriority }] };
        }
        return { rows: [] };
      },
    };

    const contact = await ensureEmergencyContact(fakeClient, {
      elderId: crypto.randomUUID(),
      caregiverId: crypto.randomUUID(),
      name: 'Mona',
      relation: 'Daughter',
      phone: '+201000000004',
    });
    assert.equal(contact.priority_order, 2);

    let lookedUpCode = null;
    const elderId = crypto.randomUUID();
    const caregiverId = crypto.randomUUID();
    const service = createFamilyService({
      repo: {
        async findElderByPairingCode(code) {
          lookedUpCode = code;
          return { user_id: elderId, name: 'Nadia' };
        },
        async findExistingLink() {
          return null;
        },
        async createPendingLink() {
          return {
            link_id: crypto.randomUUID(),
            user_id: elderId,
            caregiver_id: caregiverId,
            consent_status: 'pending',
            requested_at: new Date().toISOString(),
          };
        },
      },
      socket: { toElder() {} },
      withTransaction: async (fn) => fn({}),
    });

    await service.createLinkRequest({
      caregiverId,
      elderCodeOrPhone: '٤٨٢٩١٠',
      relation: 'Daughter',
    });
    assert.equal(lookedUpCode, '482910');

    await assert.rejects(
      () =>
        service.updatePermissions({
          actor: { user_id: elderId, role: 'elder' },
          permissions: { share_location: false },
        }),
      (err) => err.status === 400 && err.code === 'INVALID_REQUEST'
    );
  });
});

describe('DEMO-2: Consent RBAC, Admin block (403) & UUID validation (400)', () => {
  it('blocks admin, enforces family link consent, and rejects bad UUIDs with 400', async () => {
    const secret = 'rbac-test-secret-123456';
    const elderId = crypto.randomUUID();
    const linkedCaregiverId = crypto.randomUUID();
    const unlinkedCaregiverId = crypto.randomUUID();
    const adminId = crypto.randomUUID();

    const sign = (sub, role) =>
      jwt.sign({ sub, role, type: 'access' }, secret, { expiresIn: '5m' });
    const requireAuth = createRequireAuth({
      verifyToken: (t) => verifyAccessToken(t, secret),
    });
    const requireConsent = createRequireConsent({
      async findApprovedLink(elId, cgId) {
        if (elId === elderId && cgId === linkedCaregiverId) {
          return {
            user_id: elId,
            caregiver_id: cgId,
            consent_status: 'approved',
            share_meds: true,
            share_location: false,
          };
        }
        return null;
      },
    });

    const app = express();
    app.get(
      '/api/elders/:elderId/medical-card',
      requireAuth,
      blockAdmin,
      requireConsent('read_only'),
      (_req, res) => res.json({ ok: true })
    );
    app.get(
      '/api/elders/:elderId/location',
      requireAuth,
      blockAdmin,
      requireConsent('share_location'),
      (_req, res) => res.json({ ok: true })
    );
    app.get(
      '/api/family/admin-check',
      requireAuth,
      blockAdmin,
      requireRole('family'),
      (_req, res) => res.json({ ok: true })
    );
    app.use(errorHandler);

    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      const badUuidRes = await fetch(`${base}/api/elders/not-a-uuid/medical-card`, {
        headers: { Authorization: `Bearer ${sign(linkedCaregiverId, 'family')}` },
      });
      assert.equal(badUuidRes.status, 400);

      const adminRes = await fetch(`${base}/api/elders/${elderId}/medical-card`, {
        headers: { Authorization: `Bearer ${sign(adminId, 'admin')}` },
      });
      assert.equal(adminRes.status, 403);

      const sysAdminRes = await fetch(`${base}/api/elders/${elderId}/medical-card`, {
        headers: { Authorization: `Bearer ${sign(adminId, 'system_admin')}` },
      });
      assert.equal(sysAdminRes.status, 403);

      const unlinkedRes = await fetch(`${base}/api/elders/${elderId}/medical-card`, {
        headers: { Authorization: `Bearer ${sign(unlinkedCaregiverId, 'family')}` },
      });
      assert.equal(unlinkedRes.status, 403);

      const linkedCardRes = await fetch(`${base}/api/elders/${elderId}/medical-card`, {
        headers: { Authorization: `Bearer ${sign(linkedCaregiverId, 'family')}` },
      });
      assert.equal(linkedCardRes.status, 200);

      const deniedLocationRes = await fetch(`${base}/api/elders/${elderId}/location`, {
        headers: { Authorization: `Bearer ${sign(linkedCaregiverId, 'family')}` },
      });
      assert.equal(deniedLocationRes.status, 403);

      const elderOwnRes = await fetch(`${base}/api/elders/${elderId}/medical-card`, {
        headers: { Authorization: `Bearer ${sign(elderId, 'elder')}` },
      });
      assert.equal(elderOwnRes.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('DEMO-2: 24h Idempotency middleware (2xx-only caching, replay, 422, 409)', () => {
  it('caches 2xx only (clears 4xx lock), replays same body, returns 422 & 409', async () => {
    const store = createInMemoryIdemStore();
    let executions = 0;
    let shouldFailAuth = true;
    let releaseSlowRequest;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { user_id: req.get('X-Test-User') || 'user-1', role: 'family' };
      next();
    });
    app.use(createIdempotencyMiddleware({ store, ttlSeconds: 86400 }));

    app.post('/api/family/link-request', (req, res) => {
      executions += 1;
      res.status(201).json({ count: executions, code: req.body.pairing_code });
    });

    app.post('/api/flaky-auth', (_req, res) => {
      if (shouldFailAuth) {
        shouldFailAuth = false;
        return res.status(401).json({ error: { code: 'UNAUTHORIZED' } });
      }
      return res.status(201).json({ ok: true });
    });

    app.post('/api/slow', async (_req, res) => {
      await new Promise((resolve) => {
        releaseSlowRequest = resolve;
      });
      res.status(201).json({ done: true });
    });

    app.use(errorHandler);

    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      const first401 = await fetch(`${base}/api/flaky-auth`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'auth-retry-key' },
        body: JSON.stringify({ x: 1 }),
      });
      assert.equal(first401.status, 401);

      const retryAfterRefresh = await fetch(`${base}/api/flaky-auth`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'auth-retry-key' },
        body: JSON.stringify({ x: 1 }),
      });
      assert.equal(retryAfterRefresh.status, 201);

      const first = await fetch(`${base}/api/family/link-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'key-1' },
        body: JSON.stringify({ pairing_code: '482910' }),
      });
      assert.equal(first.status, 201);
      assert.deepEqual(await first.json(), { count: 1, code: '482910' });

      const replay = await fetch(`${base}/api/family/link-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Idempotency-Key': 'key-1' },
        body: JSON.stringify({ pairing_code: '482910' }),
      });
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get('x-idempotency-replayed'), 'true');
      assert.deepEqual(await replay.json(), { count: 1, code: '482910' });
      assert.equal(executions, 1);

      const mismatch = await fetch(`${base}/api/family/link-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'key-1' },
        body: JSON.stringify({ pairing_code: '999999' }),
      });
      assert.equal(mismatch.status, 422);
      const mismatchBody = await mismatch.json();
      assert.equal(mismatchBody.error.code, 'IDEMPOTENCY_KEY_REUSED');

      const otherUser = await fetch(`${base}/api/family/link-request`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'key-1',
          'X-Test-User': 'user-2',
        },
        body: JSON.stringify({ pairing_code: '999999' }),
      });
      assert.equal(otherUser.status, 201);
      assert.equal(executions, 2);

      const inflight1 = fetch(`${base}/api/slow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'slow-1' },
        body: JSON.stringify({ a: 1 }),
      });

      await new Promise((resolve) => setTimeout(resolve, 40));

      const inflight2 = await fetch(`${base}/api/slow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'slow-1' },
        body: JSON.stringify({ a: 1 }),
      });
      assert.equal(inflight2.status, 409);
      const conflictBody = await inflight2.json();
      assert.equal(conflictBody.error.code, 'REQUEST_IN_PROGRESS');

      releaseSlowRequest();
      const slowDone = await inflight1;
      assert.equal(slowDone.status, 201);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('DEMO-2: Socket.io gateway + Express HTTP polling coexistence & SMS provider', () => {
  it('exports exact 15 Flutter event names without safe_arrival and enforces them on emit', () => {
    const names = Object.values(EVENTS);
    assert.equal(names.length, 15);
    assert.equal(names.includes('safe_arrival'), false);
    assert.equal(EVENTS.CONNECTION_ACK, 'connection_ack');
    assert.equal(EVENTS.LINK_REQUEST_CREATED, 'link_request_created');
    assert.equal(EVENTS.LINK_REQUEST_UPDATED, 'link_request_updated');
    assert.equal(resolveUserRoom({ user_id: 'u1', role: 'elder' }), 'elder:u1');
    assert.equal(resolveUserRoom({ user_id: 'c1', role: 'family' }), 'caregiver:c1');
    assert.equal(resolveUserRoom({ user_id: 'a1', role: 'admin' }), null);
  });

  it('serves both Express /health and Socket.io polling cleanly on one HTTP server', async () => {
    const secret = 'socket-test-secret-123456';
    let activeApp = null;
    const httpServer = http.createServer((req, res) => activeApp(req, res));
    const gateway = createSocketGateway(httpServer, {
      verifyToken: (token) => verifyAccessToken(token, secret),
    });
    activeApp = createApp({ socket: gateway });

    try {
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${httpServer.address().port}`;

      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);

      const openBad = await fetch(`${base}/socket.io/?EIO=4&transport=polling`);
      const openBadBody = await openBad.text();
      const badSid = JSON.parse(openBadBody.slice(1)).sid;

      await fetch(`${base}/socket.io/?EIO=4&transport=polling&sid=${badSid}`, {
        method: 'POST',
        body: '40{"token":"invalid-jwt"}',
      });
      const badPoll = await (
        await fetch(`${base}/socket.io/?EIO=4&transport=polling&sid=${badSid}`)
      ).text();
      assert.ok(badPoll.includes('UNAUTHORIZED'), `Expected UNAUTHORIZED in ${badPoll}`);

      const validJwt = jwt.sign(
        { sub: 'elder-1', role: 'elder', phone: '+201000000001', type: 'access' },
        secret,
        { expiresIn: '5m' }
      );
      const openGood = await fetch(`${base}/socket.io/?EIO=4&transport=polling`);
      const goodSid = JSON.parse((await openGood.text()).slice(1)).sid;

      await fetch(`${base}/socket.io/?EIO=4&transport=polling&sid=${goodSid}`, {
        method: 'POST',
        body: `40${JSON.stringify({ token: validJwt })}`,
      });
      const goodPoll = await (
        await fetch(`${base}/socket.io/?EIO=4&transport=polling&sid=${goodSid}`)
      ).text();
      assert.ok(goodPoll.includes('connection_ack'), `Expected connection_ack in ${goodPoll}`);
      assert.ok(goodPoll.includes('elder:elder-1'), `Expected elder:elder-1 room in ${goodPoll}`);

      assert.throws(
        () => gateway.toElder('elder-1', 'safe_arrival', {}),
        /Unknown Socket.io event/
      );
    } finally {
      await gateway.close();
      if (httpServer.listening) {
        await new Promise((resolve) => httpServer.close(resolve));
      }
    }
  });

  it('supports dev SMS provider and rejects unknown provider names (SOLID O & L)', async () => {
    const devSms = createSmsProvider('dev');
    await devSms.send('+201000000001', 'Rafiq code: 123456');
    assert.throws(() => createSmsProvider('unknown'), /Unsupported SMS provider/);
  });

  it('mounts family routes with auth, idempotency, and UUID query validation', async () => {
    const secret = 'family-route-secret-123456';
    const elderId = crypto.randomUUID();
    const caregiverId = crypto.randomUUID();
    const token = jwt.sign({ sub: caregiverId, role: 'family', type: 'access' }, secret, {
      expiresIn: '5m',
    });

    const app = createApp({
      familyRouter: createFamilyRouter({
        service: {
          async listElders() {
            return { elders: [{ elder_id: elderId, name: 'Nadia' }] };
          },
          async getPermissions() {
            return { elder_id: elderId, share_meds: true };
          },
        },
        authMiddleware: createRequireAuth({
          verifyToken: (t) => verifyAccessToken(t, secret),
        }),
        idempotencyMiddleware: createIdempotencyMiddleware({ store: createInMemoryIdemStore() }),
      }),
    });

    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      const unauth = await fetch(`${base}/api/family/elders`);
      assert.equal(unauth.status, 401);

      const authRes = await fetch(`${base}/api/family/elders`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authRes.status, 200);
      const data = await authRes.json();
      assert.equal(data.elders[0].elder_id, elderId);

      const badUuidPerm = await fetch(`${base}/api/family/permissions?elder_id=123`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(badUuidPerm.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
