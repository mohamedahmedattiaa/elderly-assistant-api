import 'dotenv/config';
import { parseEnv } from './config/env.js';
import { app } from './app.js';
import { pool } from './infra/db.js';
import { redis } from './infra/redis.js';

const env = parseEnv();

const server = app.listen(env.PORT, env.HOST, () => {
  console.log(`[server] elderly-assistant-api listening on http://${env.HOST}:${env.PORT}`);
});

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] received ${signal}, shutting down cleanly...`);

  try {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });

    await pool.end();

    if (redis.status !== 'wait' && redis.status !== 'end') {
      await redis.quit();
    } else {
      redis.disconnect();
    }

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
