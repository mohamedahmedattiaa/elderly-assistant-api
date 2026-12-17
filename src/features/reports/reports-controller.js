import PDFDocument from 'pdfkit';

import { assertUuid } from '../../utils/validate.js';

import { renderWeeklyReportPdf } from './reports-pdf.js';
import { getWeeklyReportData } from './reports-service.js';

// Kept for callers that imported the renderer from the controller.
export { renderWeeklyReportPdf };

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
