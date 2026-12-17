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

import { createRemindersRouter } from './features/reminders/reminders-routes.js';
import { createAppointmentsRouter } from './features/appointments/appointments-routes.js';
import { createCheckinsRouter } from './features/checkins/checkins-routes.js';
import {
  createHospitalsRouter,
  skipsMobilePhoneNormalization,
} from './features/hospitals/hospitals-routes.js';

import { createMedicalCardRouter } from './features/medical-card/medical-card-routes.js';
import { createReportsRouter } from './features/reports/reports-routes.js';
import {
  createHomeAddressRouter,
  createLocationsRouter,
} from './features/locations/locations-routes.js';
import { createNotificationsRouter } from './features/notifications/notifications-routes.js';
import { createWayHomeRouter } from './features/way-home/way-home-routes.js';
import { createMeVoiceSettingsRouter, createVoiceRouter } from './features/voice/voice-routes.js';

export function createApp({
  socket = createNoopSocketGateway(),
  sosQueue = createNoopSosQueue(),
  escalationDelayMs = DEFAULT_ESCALATION_DELAY_MS,
  emergencyService = createDefaultEmergencyService({ socket, sosQueue, escalationDelayMs }),
  demoReturnOtp = false,
  authRouter = createAuthRouter({ demoReturnOtp }),
  familyRouter = createFamilyRouter({ socket }),
  emergencyRouter = createEmergencyRouter({ service: emergencyService }),
  emergencyContactsRouter = createEmergencyContactsRouter({ service: emergencyService }),
  remindersRouter = createRemindersRouter({ socket }),
  appointmentsRouter = createAppointmentsRouter({ socket }),
  checkinsRouter = createCheckinsRouter({ socket }),
  hospitalsRouter = createHospitalsRouter({ socket }),
  medicalCardRouter = createMedicalCardRouter(),
  reportsRouter = createReportsRouter(),
  locationsRouter = createLocationsRouter(),
  notificationsRouter = createNotificationsRouter(),
  wayHomeRouter = createWayHomeRouter(),
  homeAddressRouter = createHomeAddressRouter({ socket }),
  voiceRouter = createVoiceRouter({ socket }),
  meVoiceSettingsRouter = createMeVoiceSettingsRouter(),
} = {}) {
  const app = express();

  app.use(helmet());
  app.use(cors());
  app.use(express.json());

  // Normalize phone numbers on every route unless a feature declares an exemption.
  const normalizePhone = normalizePhoneMiddleware();

  app.use((req, res, next) => {
    if (skipsMobilePhoneNormalization(req)) {
      return next();
    }

    return normalizePhone(req, res, next);
  });

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'elderly-assistant-api',
      timestamp: new Date().toISOString(),
    });
  });

  // Demo 2
  app.use('/api/auth', authRouter);
  app.use('/api/family', familyRouter);
  app.use('/api/emergency', emergencyRouter);
  app.use('/api/elders', emergencyContactsRouter);

  // Demo 3
  app.use('/api/reminders', remindersRouter);
  app.use('/api/appointments', appointmentsRouter);
  app.use('/api/checkins', checkinsRouter);
  app.use('/api/hospitals', hospitalsRouter);
  app.use('/api/elders', medicalCardRouter);
  app.use('/api/elders', reportsRouter);
  app.use('/api/elders', homeAddressRouter);
  app.use('/api/locations', locationsRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/way-home', wayHomeRouter);

  // Demo 5
  app.use('/api/voice', voiceRouter);
  app.use('/api/me', meVoiceSettingsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export const app = createApp();
