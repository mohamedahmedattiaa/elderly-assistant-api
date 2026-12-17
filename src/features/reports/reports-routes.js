import express from 'express';

import { query as defaultQuery } from '../../infra/db.js';
import { requireAuth } from '../../middleware/auth.js';
import { blockAdmin, requireConsent } from '../../middleware/rbac.js';

import { createReportsController } from './reports-controller.js';

// Mounted on /api/elders. Family requires an approved link and share_meds.
export function createReportsRouter({
  query = defaultQuery,
  controller = createReportsController({ query }),
  authMiddleware = requireAuth,
} = {}) {
  const router = express.Router();

  router.use(authMiddleware, blockAdmin);

  router.get('/:elderId/weekly-report', requireConsent('share_meds'), controller.weeklyReport);

  router.get(
    '/:elderId/weekly-report/pdf',
    requireConsent('share_meds'),
    controller.weeklyReportPdf
  );

  return router;
}
