import { z } from 'zod';
import { AppError } from '../../middleware/error-handler.js';

const registerSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    full_name: z.string().trim().min(2).max(100).optional(),
    phone: z.string().min(1),
    password: z.string().min(8).max(128),
    role: z.enum(['elder', 'family']),
  })
  .refine((data) => Boolean(data.name || data.full_name), {
    message: 'name is required',
    path: ['name'],
  });

const verifyOtpSchema = z.object({
  phone: z.string().min(1),
  code: z.string().regex(/^\d{6}$/),
  purpose: z.enum(['register', 'password_reset']).default('register'),
});

const loginSchema = z.object({
  phone: z.string().min(1),
  password: z.string().min(1),
  role: z.enum(['elder', 'family']).optional(),
});

const refreshSchema = z.object({
  refresh_token: z.string().min(1),
});

const logoutSchema = z.object({
  refresh_token: z.string().min(1).optional(),
});

const forgotPasswordSchema = z.object({
  phone: z.string().min(1),
});

const resetPasswordSchema = z
  .object({
    phone: z.string().min(1),
    code: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
    reset_token: z.string().min(1).optional(),
    new_password: z.string().min(8).max(128),
  })
  .refine((data) => Boolean(data.code || data.reset_token), {
    message: 'code or reset_token is required',
    path: ['code'],
  });

function validate(schema, payload) {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
      .join('; ');
    throw new AppError(400, 'VALIDATION_ERROR', 'البيانات المدخلة غير صالحة', details);
  }
  return parsed.data;
}

export function createAuthController(service) {
  return {
    async register(req, res, next) {
      try {
        const data = validate(registerSchema, req.body);
        const result = await service.register({
          name: data.name || data.full_name,
          phone: data.phone,
          password: data.password,
          role: data.role,
        });
        return res.status(201).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async verifyOtp(req, res, next) {
      try {
        const data = validate(verifyOtpSchema, req.body);
        const result = await service.verifyOtp(data);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async login(req, res, next) {
      try {
        const data = validate(loginSchema, req.body);
        const result = await service.login(data);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async refresh(req, res, next) {
      try {
        const data = validate(refreshSchema, req.body);
        const result = await service.refresh(data);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async logout(req, res, next) {
      try {
        const data = validate(logoutSchema, req.body || {});
        const result = await service.logout({
          refresh_token: data.refresh_token,
          userId: req.user?.user_id,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async forgotPassword(req, res, next) {
      try {
        const data = validate(forgotPasswordSchema, req.body);
        const result = await service.forgotPassword(data);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async resetPassword(req, res, next) {
      try {
        const data = validate(resetPasswordSchema, req.body);
        const result = await service.resetPassword(data);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },
  };
}
