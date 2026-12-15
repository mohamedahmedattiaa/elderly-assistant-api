import { connectRedis, keys, redis } from './redis.js';

const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

export function createRedisRefreshStore(client = redis, ttlSeconds = REFRESH_TTL_SECONDS) {
  return {
    async save(tokenHash, meta) {
      await connectRedis(client);
      const rtKey = keys.refreshToken(tokenHash);
      const setKey = keys.userRefreshSet(meta.user_id);
      await client.set(rtKey, JSON.stringify(meta), 'EX', ttlSeconds);
      await client.sadd(setKey, tokenHash);
      await client.expire(setKey, ttlSeconds);
    },

    async consume(tokenHash) {
      await connectRedis(client);
      const rtKey = keys.refreshToken(tokenHash);
      const raw = await client.getdel(rtKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      await client.srem(keys.userRefreshSet(parsed.user_id), tokenHash);
      return parsed;
    },

    async revoke(tokenHash) {
      await connectRedis(client);
      const rtKey = keys.refreshToken(tokenHash);
      const raw = await client.getdel(rtKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        await client.srem(keys.userRefreshSet(parsed.user_id), tokenHash);
      }
    },

    async revokeAllForUser(userId) {
      await connectRedis(client);
      const setKey = keys.userRefreshSet(userId);
      const hashes = await client.smembers(setKey);
      if (hashes.length > 0) {
        const rtKeys = hashes.map((h) => keys.refreshToken(h));
        await client.del(...rtKeys);
      }
      await client.del(setKey);
    },
  };
}
