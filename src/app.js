
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { normalizePhoneMiddleware } from './middleware/normalize-phone.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import remindersRouter from './routes/reminders.js';
import eldersRouter from './routes/elders.js';
import locationsRouter from './routes/locations.js';
import wayHomeRouter from './routes/way-home.js';
import hospitalsRouter from './routes/hospitals.js';
import appointmentsRouter from './routes/appointments.js';
import checkinsRouter from './routes/checkins.js';
import notificationsRouter from './routes/notifications.js';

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

  app.use('/api/reminders', remindersRouter);
  app.use('/api/elders', eldersRouter);
  app.use('/api/locations', locationsRouter);
  app.use('/api/way-home', wayHomeRouter);
  app.use('/api/hospitals', hospitalsRouter);
  app.use('/api/appointments', appointmentsRouter);
  app.use('/api/checkins', checkinsRouter);
  app.use('/api/notifications', notificationsRouter);


  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export const app = createApp();
