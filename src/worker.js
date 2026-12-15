import 'dotenv/config';
import { parseEnv } from './config/env.js';
import { pool } from './infra/db.js';
import { connectRedis, createRedisClient, redis } from './infra/redis.js';
import { createSosQueue, createSosWorker } from './infra/jobs/sos-queue.js';
import { createRedisSocketEmitter } from './infra/socket.js';
import { createDefaultEmergencyService } from './features/emergency-sos/emergency-routes.js';

const env = parseEnv();

const emitterClient = createRedisClient(env.REDIS_URL);
await connectRedis(emitterClient);

const socket = createRedisSocketEmitter(emitterClient);
const sosQueue = createSosQueue({
  redisUrl: env.REDIS_URL,
  defaultDelayMs: env.SOS_ESCALATION_DELAY_MS,
});

const emergencyService = createDefaultEmergencyService({
  socket,
  sosQueue,
  escalationDelayMs: env.SOS_ESCALATION_DELAY_MS,
});

const sosWorker = createSosWorker({
  redisUrl: env.REDIS_URL,
  processor: (job) => emergencyService.processEscalationStep(job.data),
});

const recovered = await emergencyService.recoverOverdueEscalations();
console.log(
  `[worker] SOS escalation worker ready (delay=${env.SOS_ESCALATION_DELAY_MS}ms, recovered=${recovered})`
);

async function closeRedis(client) {
  if (client.status !== 'wait' && client.status !== 'end') {
    await client.quit();
  } else {
    client.disconnect();
  }
}

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[worker] received ${signal}, shutting down cleanly...`);

  try {
    await sosWorker.close();
    await sosQueue.close();
    await pool.end();
    await Promise.allSettled([closeRedis(emitterClient), closeRedis(redis)]);
    process.exit(0);
  } catch (err) {
    console.error('[worker] error during graceful shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
