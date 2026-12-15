import 'dotenv/config';
import http from 'node:http';
import { parseEnv } from './config/env.js';
import { createApp } from './app.js';
import { pool } from './infra/db.js';
import { redis } from './infra/redis.js';
import { createSocketGateway } from './infra/socket.js';
import { verifyAccessToken } from './middleware/auth.js';

const env = parseEnv();

let activeApp = null;
const httpServer = http.createServer((req, res) => activeApp(req, res));
const socket = createSocketGateway(httpServer, {
  verifyToken: (token) => verifyAccessToken(token, env.JWT_SECRET),
});
activeApp = createApp({ socket });

httpServer.listen(env.PORT, env.HOST, () => {
  console.log(`[server] elderly-assistant-api listening on http://${env.HOST}:${env.PORT}`);
});

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] received ${signal}, shutting down cleanly...`);

  try {
    await socket.close();

    if (httpServer.listening) {
      await new Promise((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    }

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
