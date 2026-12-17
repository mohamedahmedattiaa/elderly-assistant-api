import crypto from 'node:crypto';
import { AppError } from '../../middleware/error-handler.js';

const OTP_TTL_SECONDS = 300;
const MAX_PAIRING_CODE_ATTEMPTS = 5;
const DUMMY_PASSWORD_HASH = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
const PHONE_CONSTRAINTS = new Set(['elder_user_phone_key', 'caregiver_phone_key']);

function maskPhone(phone) {
  if (!phone || phone.length < 7) return phone;
  return `${phone.slice(0, 5)} ••• ${phone.slice(-4)}`;
}

function generateSixDigitCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function toPublicUser(user) {
  return {
    user_id: user.user_id,
    role: user.role,
    name: user.name,
    phone: user.phone,
    home_address: user.home_address ?? null,
    pairing_code: user.pairing_code ?? null,
  };
}

function phoneConflictError() {
  return new AppError(
    409,
    'PHONE_ALREADY_REGISTERED',
    'رقم الهاتف مسجل بالفعل',
    'Phone number is already registered'
  );
}

export function createAuthService({
  repo,
  sms,
  hasher,
  tokens,
  otpStore,
  refreshStore,
  withTransaction,
  demoReturnOtp = false,
}) {
  async function issueSession(user, clientType = 'mobile') {
    const publicUser = toPublicUser(user);
    const claims = { ...publicUser, client_type: clientType };
    const access_token = tokens.issueAccess(claims);
    const refresh_token = tokens.issueRefresh(claims);
    const tokenHash = sha256(refresh_token);

    await refreshStore.save(tokenHash, {
      user_id: publicUser.user_id,
      role: publicUser.role,
    });

    return {
      access_token,
      refresh_token,
      ...publicUser,
    };
  }

  return {
    async register({ name, phone, password, role }) {
      if (role !== 'elder' && role !== 'family') {
        throw new AppError(
          400,
          'INVALID_ROLE',
          'الدور المسموح به هو elder أو family فقط',
          'Registration only allows role "elder" or "family"'
        );
      }

      const existing = await repo.findByPhone(phone);
      if (existing) {
        throw phoneConflictError();
      }

      await otpStore.assertRateLimit(phone);

      const passwordHash = await hasher.hash(password);
      let user;

      if (role === 'elder') {
        for (let attempt = 0; attempt < MAX_PAIRING_CODE_ATTEMPTS; attempt += 1) {
          const pairingCode = generateSixDigitCode();
          try {
            user = await repo.createElder({ name, phone, passwordHash, pairingCode });
            break;
          } catch (err) {
            if (err?.code === '23505' && PHONE_CONSTRAINTS.has(err?.constraint)) {
              throw phoneConflictError();
            }
            if (
              err?.code === '23505' &&
              err?.constraint === 'elder_user_pairing_code_key' &&
              attempt < MAX_PAIRING_CODE_ATTEMPTS - 1
            ) {
              continue;
            }
            throw err;
          }
        }
      } else {
        try {
          user = await withTransaction((client) =>
            repo.createCaregiverWithAccount({ name, phone, passwordHash }, client)
          );
        } catch (err) {
          if (err?.code === '23505' && PHONE_CONSTRAINTS.has(err?.constraint)) {
            throw phoneConflictError();
          }
          throw err;
        }
      }

      const otp = await otpStore.create(phone, 'register');
      await sms.send(phone, `Rafiq verification code: ${otp}`);

      return {
        user_id: user.user_id,
        role: user.role,
        phone: user.phone,
        phone_masked: maskPhone(user.phone),
        pairing_code: user.pairing_code ?? null,
        otp_sent: true,
        otp_expires_in_seconds: OTP_TTL_SECONDS,
        ...(demoReturnOtp ? { dev_otp: otp } : {}),
      };
    },

    async verifyOtp({ phone, code, purpose = 'register', client_type: clientType = 'mobile' }) {
      const valid = await otpStore.verify(phone, code, purpose);
      if (!valid) {
        throw new AppError(
          400,
          'INVALID_OTP',
          'رمز التحقق غير صحيح أو منتهي الصلاحية',
          'Verification code is invalid or expired'
        );
      }

      if (purpose === 'password_reset') {
        const reset_token = await otpStore.createResetToken(phone);
        return {
          verified: true,
          phone,
          reset_token,
        };
      }

      const user = await repo.findByPhone(phone);
      if (!user) {
        throw new AppError(404, 'USER_NOT_FOUND', 'الحساب غير موجود', 'User account was not found');
      }

      await repo.markVerified(user.user_id, user.role);
      return issueSession(user, clientType);
    },

    async login({ phone, password, role, client_type: clientType = 'mobile' }) {
      const user = await repo.findByPhone(phone, role || null);
      const hashToCompare = user ? user.password_hash : DUMMY_PASSWORD_HASH;
      const passwordMatches = await hasher.compare(password, hashToCompare);

      if (!user || !passwordMatches) {
        throw new AppError(
          401,
          'INVALID_CREDENTIALS',
          'رقم الهاتف أو كلمة المرور غير صحيحة',
          'Invalid phone number or password'
        );
      }

      if (!user.is_verified) {
        throw new AppError(
          403,
          'PHONE_NOT_VERIFIED',
          'يرجى تأكيد رقم الهاتف برمز التحقق أولاً',
          'Phone number is not verified; please verify your OTP first'
        );
      }

      if (user.role === 'family' && typeof repo.touchCaregiverLastLogin === 'function') {
        await repo.touchCaregiverLastLogin(user.user_id);
      }

      return issueSession(user, clientType);
    },

    async refresh({ refresh_token }) {
      let payload;
      try {
        payload = tokens.verifyRefresh(refresh_token);
      } catch {
        throw new AppError(
          401,
          'INVALID_REFRESH_TOKEN',
          'رمز التحديث غير صالح أو منتهي الصلاحية',
          'Refresh token is invalid or expired'
        );
      }

      const tokenHash = sha256(refresh_token);
      const stored = await refreshStore.consume(tokenHash);
      if (!stored || stored.user_id !== payload.sub) {
        throw new AppError(
          401,
          'INVALID_REFRESH_TOKEN',
          'رمز التحديث غير صالح أو تم استخدامه مسبقاً',
          'Refresh token has been revoked or already rotated'
        );
      }

      // A rotated session keeps the client type it was issued for.
      const clientType = payload.client_type || 'mobile';

      const user = await repo.findById(payload.sub, payload.role);
      if (!user) {
        throw new AppError(
          401,
          'INVALID_REFRESH_TOKEN',
          'الحساب غير موجود',
          'User account no longer exists'
        );
      }

      return issueSession(user, clientType);
    },

    async logout({ refresh_token, userId }) {
      if (refresh_token) {
        await refreshStore.revoke(sha256(refresh_token));
      } else if (userId) {
        await refreshStore.revokeAllForUser(userId);
      }
      return { logged_out: true };
    },

    async forgotPassword({ phone }) {
      await otpStore.assertRateLimit(phone);

      const user = await repo.findByPhone(phone);
      let devOtp;
      if (user) {
        devOtp = await otpStore.create(phone, 'password_reset');
        await sms.send(phone, `Rafiq password reset code: ${devOtp}`);
      }

      return {
        otp_sent: true,
        otp_expires_in_seconds: OTP_TTL_SECONDS,
        ...(demoReturnOtp && devOtp ? { dev_otp: devOtp } : {}),
      };
    },

    async resetPassword({ phone, code, reset_token, new_password }) {
      let authorized = false;

      if (reset_token) {
        authorized = await otpStore.consumeResetToken(phone, reset_token);
      } else if (code) {
        authorized = await otpStore.verify(phone, code, 'password_reset');
      }

      if (!authorized) {
        throw new AppError(
          400,
          'INVALID_OTP',
          'رمز إعادة تعيين كلمة المرور غير صحيح أو منتهي الصلاحية',
          'Password reset code or token is invalid or expired'
        );
      }

      const user = await repo.findByPhone(phone);
      if (!user) {
        throw new AppError(404, 'USER_NOT_FOUND', 'الحساب غير موجود', 'User account was not found');
      }

      const passwordHash = await hasher.hash(new_password);
      await repo.updatePasswordHash(user.user_id, user.role, passwordHash);
      await refreshStore.revokeAllForUser(user.user_id);

      return { password_reset: true };
    },
  };
}
