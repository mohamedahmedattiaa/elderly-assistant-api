import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { normalizePhoneMiddleware } from './middleware/normalize-phone.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';

export function createApp() {
  const app = express();

  app.use(helmet());
  app.use(cors());
  app.use(express.json());
  app.use(normalizePhoneMiddleware());

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'elderly-assistant-api',
      timestamp: new Date().toISOString(),
    });
  });

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export const app = createApp();
