import { connectRedis, keys, redis } from './redis.js';

const SOS_STATE_TTL_SECONDS = 86_400;

export function createRedisSosStateStore(client = redis, ttlSeconds = SOS_STATE_TTL_SECONDS) {
  return {
    async save(eventId, state) {
      try {
        await connectRedis(client);
        await client.set(keys.sosState(eventId), JSON.stringify(state), 'EX', ttlSeconds);
      } catch (err) {
        console.error('[sos-state] failed to save state:', err);
      }
    },
    async get(eventId) {
      try {
        await connectRedis(client);
        const raw = await client.get(keys.sosState(eventId));
        return raw ? JSON.parse(raw) : null;
      } catch (err) {
        console.error('[sos-state] failed to read state:', err);
        return null;
      }
    },
    async clear(eventId) {
      try {
        await connectRedis(client);
        await client.del(keys.sosState(eventId));
      } catch (err) {
        console.error('[sos-state] failed to clear state:', err);
      }
    },
  };
}

export function createNoopSosStateStore() {
  const store = new Map();
  return {
    async save(eventId, state) {
      store.set(eventId, state);
    },
    async get(eventId) {
      return store.get(eventId) || null;
    },
    async clear(eventId) {
      store.delete(eventId);
    },
  };
}
