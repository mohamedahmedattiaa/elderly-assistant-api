import 'dotenv/config';
import http from 'node:http';
import { parseEnv } from './config/env.js';
import { createApp } from './app.js';
import { pool } from './infra/db.js';
import { connectRedis, createRedisClient, redis } from './infra/redis.js';
import { createSosQueue, createSosWorker } from './infra/jobs/sos-queue.js';
import { createSocketGateway } from './infra/socket.js';
import { createDefaultEmergencyService } from './features/emergency-sos/emergency-routes.js';
import { verifyAccessToken } from './middleware/auth.js';

const env = parseEnv();

const pubClient = createRedisClient(env.REDIS_URL);
const subClient = createRedisClient(env.REDIS_URL);
await Promise.all([connectRedis(pubClient), connectRedis(subClient)]);

const sosQueue = createSosQueue({
  redisUrl: env.REDIS_URL,
  defaultDelayMs: env.SOS_ESCALATION_DELAY_MS,
});

let activeApp = null;
const httpServer = http.createServer((req, res) => activeApp(req, res));
const socket = createSocketGateway(httpServer, {
  verifyToken: (token) => verifyAccessToken(token, env.JWT_SECRET),
  pubClient,
  subClient,
});

const emergencyService = createDefaultEmergencyService({
  socket,
  sosQueue,
  escalationDelayMs: env.SOS_ESCALATION_DELAY_MS,
});

activeApp = createApp({
  socket,
  sosQueue,
  emergencyService,
  escalationDelayMs: env.SOS_ESCALATION_DELAY_MS,
  demoReturnOtp: env.SMS_PROVIDER === 'dev' && env.DEMO_RETURN_OTP,
});

let inlineWorker = null;
if (env.SOS_INLINE_WORKER) {
  inlineWorker = createSosWorker({
    redisUrl: env.REDIS_URL,
    processor: (job) => emergencyService.processEscalationStep(job.data),
  });
  await emergencyService.recoverOverdueEscalations();
  console.log('[server] inline BullMQ SOS worker enabled');
}

httpServer.listen(env.PORT, env.HOST, () => {
  console.log(`[server] elderly-assistant-api listening on http://${env.HOST}:${env.PORT}`);
});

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
  console.log(`[server] received ${signal}, shutting down cleanly...`);

  try {
    if (inlineWorker) {
      await inlineWorker.close();
    }

    await socket.close();

    if (httpServer.listening) {
      await new Promise((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    }

    await sosQueue.close();
    await pool.end();
    await Promise.allSettled([closeRedis(pubClient), closeRedis(subClient), closeRedis(redis)]);

    process.exit(0);
  } catch (err) {
    console.error('[server] error during graceful shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
