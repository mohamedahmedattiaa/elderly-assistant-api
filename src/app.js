import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { normalizePhoneMiddleware } from './middleware/normalize-phone.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createAuthRouter } from './features/auth/auth-routes.js';
import { createFamilyRouter } from './features/family/family-routes.js';
import {
  createDefaultEmergencyService,
  createEmergencyContactsRouter,
  createEmergencyRouter,
} from './features/emergency-sos/emergency-routes.js';
import { createNoopSosQueue, DEFAULT_ESCALATION_DELAY_MS } from './infra/jobs/sos-queue.js';
import { createNoopSocketGateway } from './infra/socket.js';

export function createApp({
  socket = createNoopSocketGateway(),
  sosQueue = createNoopSosQueue(),
  escalationDelayMs = DEFAULT_ESCALATION_DELAY_MS,
  emergencyService = createDefaultEmergencyService({ socket, sosQueue, escalationDelayMs }),
  authRouter = createAuthRouter(),
  familyRouter = createFamilyRouter({ socket }),
  emergencyRouter = createEmergencyRouter({ service: emergencyService }),
  emergencyContactsRouter = createEmergencyContactsRouter({ service: emergencyService }),
} = {}) {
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

  app.use('/api/auth', authRouter);
  app.use('/api/family', familyRouter);
  app.use('/api/emergency', emergencyRouter);
  app.use('/api/elders', emergencyContactsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export const app = createApp();
