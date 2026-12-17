import test from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/app.js';
import { createReportsController } from '../src/features/reports/reports-controller.js';
import { createReportsRouter } from '../src/features/reports/reports-routes.js';
import { createJwtTokenProvider } from '../src/infra/jwt.js';

const ELDER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';

const REPORT = {
  elder_id: ELDER,
  elder_name: 'Nadia',
  adherence_percent: 71,
  delta_vs_last_week_percent: 14,
  daily_adherence: [{ day_ar: 'ح', day_en: 'S', ratio: 1, mood: 'happy' }],
  hydration_cups_avg: 6,
  hydration_cups_goal: 8,
  active_movement_days: 3,
  pdf_download_url: `/api/elders/${ELDER}/weekly-report/pdf`,
};

async function withApp(loadReport, fn) {
  const secret = 'reports-routes-test-secret-123456';
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const tokens = createJwtTokenProvider({
    accessSecret: secret,
    refreshSecret: 'reports-routes-test-refresh-123456',
  });
  const app = createApp({
    reportsRouter: createReportsRouter({
      controller: createReportsController({ query: async () => ({ rows: [] }), loadReport }),
    }),
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (path, role = 'elder', userId = ELDER) =>
      fetch(`${base}${path}`, {
        headers: {
          Authorization: `Bearer ${tokens.issueAccess({ user_id: userId, role, phone: '+201000000001' })}`,
        },
      });
    await fn(get);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
}

test('weekly report JSON omits elder_name and keeps the documented fields', async () => {
  await withApp(
    async () => ({ ...REPORT }),
    async (get) => {
      const response = await get(`/api/elders/${ELDER}/weekly-report`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(Object.hasOwn(body, 'elder_name'), false);
      assert.equal(body.adherence_percent, 71);
      assert.equal(body.pdf_download_url, REPORT.pdf_download_url);
    }
  );
});

test('weekly report PDF streams a real PDF with attachment headers', async () => {
  await withApp(
    async () => ({ ...REPORT }),
    async (get) => {
      const response = await get(`/api/elders/${ELDER}/weekly-report/pdf`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      assert.equal(
        response.headers.get('content-disposition'),
        `attachment; filename="weekly-report-${ELDER}.pdf"`
      );
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
    }
  );
});

test('a data error before streaming returns a JSON error without PDF headers', async () => {
  await withApp(
    async () => {
      throw Object.assign(new Error('boom'), { status: 500 });
    },
    async (get) => {
      const response = await get(`/api/elders/${ELDER}/weekly-report/pdf`);
      assert.notEqual(response.headers.get('content-type'), 'application/pdf');
      assert.equal(response.headers.get('content-disposition'), null);
      assert.equal(response.status, 500);
    }
  );
});

test('reports keep authorization: other elder 403, admin 403, bad id 400', async () => {
  let loads = 0;
  await withApp(
    async () => {
      loads += 1;
      return { ...REPORT };
    },
    async (get) => {
      for (const suffix of ['', '/pdf']) {
        assert.equal((await get(`/api/elders/${OTHER}/weekly-report${suffix}`)).status, 403);
        assert.equal(
          (
            await get(
              `/api/elders/${ELDER}/weekly-report${suffix}`,
              'admin',
              '30000000-0000-4000-8000-000000000001'
            )
          ).status,
          403
        );
        assert.equal((await get(`/api/elders/nope/weekly-report${suffix}`)).status, 400);
      }
    }
  );
  assert.equal(loads, 0);
});

test('weekly report PDF for an Arabic elder name embeds the Arabic font', async () => {
  await withApp(
    async () => ({ ...REPORT, elder_name: 'نادية سعيد' }),
    async (get) => {
      const response = await get(`/api/elders/${ELDER}/weekly-report/pdf`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
      assert.match(bytes.toString('latin1'), /NotoNaskhArabic-Regular/);
    }
  );
});
