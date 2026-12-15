import crypto from 'node:crypto';
import { connectRedis, keys, redis } from '../infra/redis.js';
import { AppError } from './error-handler.js';

const DEFAULT_TTL_SECONDS = 86400;
const DEFAULT_LOCK_SECONDS = 60;

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        acc[key] = canonicalize(value[key]);
        return acc;
      }, {});
  }
  return value;
}

export function hashRequestBody(body) {
  const serialized = JSON.stringify(canonicalize(body ?? {}));
  return crypto.createHash('sha256').update(serialized).digest('hex');
}

export function createRedisIdempotencyStore(client = redis) {
  return {
    async acquireLock(key, value, ttlSeconds) {
      await connectRedis(client);
      const res = await client.set(key, JSON.stringify(value), 'EX', ttlSeconds, 'NX');
      return res === 'OK';
    },
    async get(key) {
      await connectRedis(client);
      const raw = await client.get(key);
      return raw ? JSON.parse(raw) : null;
    },
    async set(key, value, ttlSeconds) {
      await connectRedis(client);
      await client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    },
    async del(key) {
      await connectRedis(client);
      await client.del(key);
    },
  };
}

export function createIdempotencyMiddleware({
  store = createRedisIdempotencyStore(),
  ttlSeconds = DEFAULT_TTL_SECONDS,
  lockSeconds = DEFAULT_LOCK_SECONDS,
} = {}) {
  return async (req, res, next) => {
    const rawKey = req.get('Idempotency-Key') || req.get('X-Idempotency-Key');
    if (!rawKey || !rawKey.trim()) {
      return next();
    }

    const idemKey = rawKey.trim();
    const userId = req.user?.user_id || 'anonymous';
    const route = `${req.method}:${req.baseUrl}${req.path}`;
    const cacheKey = keys.idem(userId, route, idemKey);
    const bodyHash = hashRequestBody(req.body);

    try {
      const acquired = await store.acquireLock(
        cacheKey,
        { state: 'processing', bodyHash },
        lockSeconds
      );

      if (!acquired) {
        const existing = await store.get(cacheKey);
        if (!existing || existing.state === 'processing') {
          return next(
            new AppError(
              409,
              'REQUEST_IN_PROGRESS',
              'هذا الطلب قيد التنفيذ حالياً، يرجى الانتظار',
              'A request with this Idempotency-Key is still in progress'
            )
          );
        }

        if (existing.bodyHash !== bodyHash) {
          return next(
            new AppError(
              422,
              'IDEMPOTENCY_KEY_REUSED',
              'تم استخدام مفتاح عدم التكرار مسبقاً مع بيانات مختلفة',
              'Idempotency-Key was already used with a different request payload'
            )
          );
        }

        res.set('X-Idempotency-Replayed', 'true');
        return res.status(existing.statusCode).json(existing.body);
      }

      let completed = false;
      const originalJson = res.json.bind(res);

      res.json = (payload) => {
        completed = true;
        const statusCode = res.statusCode;

        if (statusCode >= 200 && statusCode < 300) {
          store
            .set(cacheKey, { state: 'completed', statusCode, body: payload, bodyHash }, ttlSeconds)
            .catch((err) => console.error('[idempotency] failed to persist response:', err));
        } else {
          store
            .del(cacheKey)
            .catch((err) => console.error('[idempotency] failed to clear error lock:', err));
        }

        return originalJson(payload);
      };

      res.on('close', () => {
        if (!completed) {
          store
            .del(cacheKey)
            .catch((err) => console.error('[idempotency] failed to clear aborted lock:', err));
        }
      });

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export const idempotency = createIdempotencyMiddleware();
