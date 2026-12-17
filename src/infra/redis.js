import Redis from 'ioredis';

export const keys = Object.freeze({
  otp: (phone) => `otp:${phone}`,
  otpReset: (phone) => `otp:reset:${phone}`,
  otpRate: (phone) => `otp:rate:${phone}`,
  otpCooldown: (phone) => `otp:cooldown:${phone}`,
  otpAttempts: (phone, purpose) => `otp:attempts:${purpose}:${phone}`,
  resetToken: (tokenHash) => `otp:reset-token:${tokenHash}`,
  refreshToken: (tokenHash) => `rt:${tokenHash}`,
  userRefreshSet: (userId) => `rt:user:${userId}`,
  idem: (userId, route, key) => `idem:${userId}:${route}:${key}`,
  sosState: (sosId) => `sos:${sosId}:state`,
  voiceRate: (userId) => `rl:voice:${userId}`,
});

export function createRedisClient(url = process.env.REDIS_URL || 'redis://localhost:6379') {
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: null,
    family: 0,
  });

  client.on('error', (err) => {
    console.error('[redis] client error:', err);
  });

  return client;
}

export const redis = createRedisClient();

export async function connectRedis(client = redis) {
  if (client.status === 'ready' || client.status === 'connecting') {
    return client;
  }
  await client.connect();
  return client;
}
