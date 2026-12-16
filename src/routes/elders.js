import express from 'express';
import PDFDocument from 'pdfkit';
import { query as defaultQuery } from '../infra/db.js';
import { assertUuid } from '../utils/validate.js';
import { getWeeklyReportData } from '../features/reports/weekly-report.js';
import { requireAuth } from '../middleware/auth.js';
import { AppError } from '../middleware/error-handler.js';
import { blockAdmin, requireConsent, requireRole } from '../middleware/rbac.js';

export function createEldersRouter({ query = defaultQuery } = {}) {
  const router = express.Router();

  // All elder routes require authentication.
  // Admin accounts are not allowed to access these endpoints.
  router.use(requireAuth, blockAdmin);

  // GET Home Address
  // Family requires approved link and share_location permission.
  router.get('/:elderId/home-address', requireConsent('share_location'), async (req, res, next) => {
    try {
      const { elderId } = req.params;

      const result = await query(
        `SELECT user_id, home_address, home_latitude, home_longitude
         FROM elder_user
         WHERE user_id = $1`,
        [elderId]
      );

      if (!result.rowCount) {
        throw new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');
      }

      return res.json({
        home: result.rows[0],
      });
    } catch (error) {
      next(error);
    }
  });

  // PUT Home Address
  // Only the elder can update their own home address.
  router.put(
    '/:elderId/home-address',
    requireRole('elder'),
    (req, res, next) => {
      if (req.user.user_id !== req.params.elderId) {
        return next(
          new AppError(
            403,
            'FORBIDDEN',
            'يمكنك تحديث عنوان منزلك فقط',
            'You can only update your own home address'
          )
        );
      }

      next();
    },
    async (req, res, next) => {
      try {
        const { elderId } = req.params;
        const { home_address, home_latitude, home_longitude } = req.body;

        if (
          home_address !== undefined &&
          home_address !== null &&
          (typeof home_address !== 'string' || home_address.length > 255)
        ) {
          throw new AppError(
            400,
            'INVALID_HOME_ADDRESS',
            'عنوان المنزل غير صالح',
            'Invalid home address'
          );
        }

        if (
          home_latitude !== undefined &&
          home_latitude !== null &&
          (typeof home_latitude !== 'number' || home_latitude < -90 || home_latitude > 90)
        ) {
          throw new AppError(
            400,
            'INVALID_HOME_LATITUDE',
            'خط عرض المنزل غير صالح',
            'Invalid home latitude'
          );
        }

        if (
          home_longitude !== undefined &&
          home_longitude !== null &&
          (typeof home_longitude !== 'number' || home_longitude < -180 || home_longitude > 180)
        ) {
          throw new AppError(
            400,
            'INVALID_HOME_LONGITUDE',
            'خط طول المنزل غير صالح',
            'Invalid home longitude'
          );
        }

        const result = await query(
          `UPDATE elder_user
         SET home_address = $1,
             home_latitude = $2,
             home_longitude = $3
         WHERE user_id = $4
         RETURNING user_id, home_address, home_latitude, home_longitude`,
          [home_address ?? null, home_latitude ?? null, home_longitude ?? null, elderId]
        );

        if (!result.rowCount) {
          throw new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');
        }

        return res.json({
          message: 'Home address updated successfully',
          home: result.rows[0],
        });
      } catch (error) {
        next(error);
      }
    }
  );

  // GET Weekly Report
  // Family requires approved link and share_meds permission.
  router.get('/:elderId/weekly-report', requireConsent('share_meds'), async (req, res, next) => {
    try {
      const { elderId } = req.params;
      assertUuid(elderId, 'elderId');

      const report = await getWeeklyReportData(elderId, { query });
      delete report.elder_name;

      return res.json(report);
    } catch (error) {
      next(error);
    }
  });

  function renderWeeklyReportPdf(doc, report) {
    // NOTE: the default PDF fonts cannot render Arabic. Content stays English
    // until an approved Arabic font asset and shaping approach exist.
    doc.fontSize(20).text('Weekly Health Report', { align: 'center' });
    doc.moveDown();
    doc.fontSize(12).text(`Elder: ${report.elder_name}`);
    doc.text('Period: Last 7 days');
    doc.text(
      `Generated: ${new Date().toLocaleString('en-GB', {
        timeZone: 'Africa/Cairo',
      })}`
    );
    doc.moveDown();

    doc.fontSize(16).text('Adherence');
    doc.fontSize(11);
    doc.text(`Adherence: ${report.adherence_percent}%`);
    doc.text(`Change vs last week: ${report.delta_vs_last_week_percent} points`);
    doc.moveDown();

    doc.fontSize(16).text('Daily Breakdown');
    doc.fontSize(11);
    for (const day of report.daily_adherence) {
      doc.text(
        `${day.day_en}: adherence ${Math.round(day.ratio * 100)}% | mood ${day.mood ?? 'N/A'}`
      );
    }
    doc.moveDown();

    doc.fontSize(16).text('Lifestyle');
    doc.fontSize(11);
    doc.text(`Hydration: ${report.hydration_cups_avg} / ${report.hydration_cups_goal} cups`);
    doc.text(`Active movement days: ${report.active_movement_days}`);
  }

  // GET Weekly Report PDF
  // Uses the same authorization and data source as the JSON report.
  router.get(
    '/:elderId/weekly-report/pdf',
    requireConsent('share_meds'),
    async (req, res, next) => {
      let doc;

      const fail = (error) => {
        if (res.headersSent) {
          // Response already streaming: cannot send a JSON error any more.
          res.destroy(error);
          return;
        }
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Disposition');
        next(error);
      };

      try {
        const { elderId } = req.params;
        assertUuid(elderId, 'elderId');

        const report = await getWeeklyReportData(elderId, { query });

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="weekly-report-${elderId}.pdf"`);

        doc = new PDFDocument({ margin: 50 });
        doc.on('error', fail);
        res.on('close', () => {
          if (!res.writableEnded) doc.destroy();
        });
        doc.pipe(res);

        renderWeeklyReportPdf(doc, report);
        doc.end();
      } catch (error) {
        if (doc) doc.destroy();
        fail(error);
      }
    }
  );

  return router;
}

export default createEldersRouter();
