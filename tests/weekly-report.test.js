import test from 'node:test';
import assert from 'node:assert/strict';

import { getWeeklyReportData } from '../src/features/reports/reports-service.js';

const ELDER = '10000000-0000-4000-8000-000000000001';

function fakeQuery(
  checkinRows,
  elderRows = [{ user_id: ELDER, name: 'Nadia', water_goal_cups: 8 }]
) {
  return async (sql) =>
    sql.includes('FROM elder_user') ? { rows: elderRows } : { rows: checkinRows };
}

test('getWeeklyReportData returns every documented field', async () => {
  // 2026-10-23 (Friday, Cairo). Window = 2026-10-17 .. 2026-10-23.
  const now = new Date('2026-10-23T10:00:00Z');
  const rows = [
    { day: '2026-10-23', took: true, mood: 'happy', water: 6, moved: true },
    { day: '2026-10-22', took: true, mood: 'fine', water: 8, moved: false },
    { day: '2026-10-21', took: false, mood: 'tired', water: 4, moved: true },
    { day: '2026-10-14', took: true, mood: 'happy', water: 8, moved: true },
  ];

  const report = await getWeeklyReportData(ELDER, {
    query: fakeQuery(rows),
    now,
  });

  assert.equal(report.elder_id, ELDER);
  assert.equal(report.adherence_percent, 29); // 2 of 7
  assert.equal(report.delta_vs_last_week_percent, 29 - 14); // last week 1 of 7
  assert.equal(report.daily_adherence.length, 7);
  assert.deepEqual(Object.keys(report.daily_adherence[0]), ['day_ar', 'day_en', 'ratio', 'mood']);
  assert.equal(report.daily_adherence[6].day_en, 'F'); // Friday last
  assert.equal(report.daily_adherence[6].ratio, 1);
  assert.equal(report.hydration_cups_avg, 6); // (6+8+4)/3
  assert.equal(report.hydration_cups_goal, 8);
  assert.equal(report.active_movement_days, 2);
  assert.equal(report.pdf_download_url, `/api/elders/${ELDER}/weekly-report/pdf`);
});

test('getWeeklyReportData returns zeros without check-ins and 404 for unknown elder', async () => {
  const report = await getWeeklyReportData(ELDER, { query: fakeQuery([]) });
  assert.equal(report.adherence_percent, 0);
  assert.equal(report.hydration_cups_avg, 0);
  assert.equal(report.active_movement_days, 0);

  await assert.rejects(
    getWeeklyReportData(ELDER, { query: fakeQuery([], []) }),
    (error) => error.status === 404 && error.code === 'ELDER_NOT_FOUND'
  );
});
