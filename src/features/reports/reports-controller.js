import PDFDocument from 'pdfkit';

import { assertUuid } from '../../utils/validate.js';

import { getWeeklyReportData } from './weekly-report.js';

export function renderWeeklyReportPdf(doc, report) {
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

export function createReportsController({ query, loadReport = getWeeklyReportData }) {
  return {
    // GET Weekly Report
    async weeklyReport(req, res, next) {
      try {
        const { elderId } = req.params;
        assertUuid(elderId, 'elderId');

        const report = await loadReport(elderId, { query });
        delete report.elder_name;

        return res.json(report);
      } catch (error) {
        return next(error);
      }
    },

    // GET Weekly Report PDF
    // Uses the same authorization and data source as the JSON report.
    async weeklyReportPdf(req, res, next) {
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

        const report = await loadReport(elderId, { query });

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
    },
  };
}
