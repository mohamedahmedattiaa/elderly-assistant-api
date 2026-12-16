import { query as defaultQuery } from '../../infra/db.js';
import { AppError } from '../../middleware/error-handler.js';

const DAY_AR = ['ح', 'ن', 'ث', 'ر', 'خ', 'ج', 'س'];
const DAY_EN = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const CAIRO_TZ = 'Africa/Cairo';

function cairoDateString(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: CAIRO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function shiftDay(dateString, offsetDays) {
  const date = new Date(`${dateString}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

/**
 * Shared source for GET /weekly-report and its PDF.
 *
 * The schema has no per-dose history, so adherence is derived from daily
 * check-ins: a day counts as adherent when any check-in that day reported
 * took_medicines = true. Days without a check-in count as not adherent.
 */
export async function getWeeklyReportData(
  elderId,
  { query = defaultQuery, now = new Date() } = {}
) {
  const elder = await query(
    'SELECT user_id, name, water_goal_cups FROM elder_user WHERE user_id = $1',
    [elderId]
  );

  if (!elder.rows.length) {
    throw new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');
  }

  const today = cairoDateString(now);
  const windowStart = shiftDay(today, -13);

  const checkins = await query(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, took, mood, water, moved
     FROM (
       SELECT (created_at AT TIME ZONE 'Africa/Cairo')::date AS day,
              BOOL_OR(took_medicines) AS took,
              (ARRAY_AGG(mood ORDER BY created_at DESC))[1] AS mood,
              MAX(water_cups) AS water,
              BOOL_OR(moved_today) AS moved
       FROM daily_checkin
       WHERE user_id = $1
         AND (created_at AT TIME ZONE 'Africa/Cairo')::date >= $2::date
       GROUP BY 1
     ) per_day`,
    [elderId, windowStart]
  );

  const byDay = new Map(checkins.rows.map((row) => [row.day, row]));

  const thisWeek = Array.from({ length: 7 }, (_, i) => shiftDay(today, i - 6));
  const lastWeek = thisWeek.map((day) => shiftDay(day, -7));

  const adherentCount = (days) => days.filter((day) => byDay.get(day)?.took === true).length;

  const adherencePercent = Math.round((adherentCount(thisWeek) / 7) * 100);
  const lastWeekPercent = Math.round((adherentCount(lastWeek) / 7) * 100);

  const dailyAdherence = thisWeek.map((day) => {
    const row = byDay.get(day);
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    return {
      day_ar: DAY_AR[weekday],
      day_en: DAY_EN[weekday],
      ratio: row?.took === true ? 1 : 0,
      mood: row?.mood ?? null,
    };
  });

  const waterDays = thisWeek
    .map((day) => byDay.get(day))
    .filter((row) => row && row.water !== null);
  const hydrationAvg = waterDays.length
    ? Math.round(waterDays.reduce((sum, row) => sum + Number(row.water), 0) / waterDays.length)
    : 0;

  return {
    elder_id: elderId,
    elder_name: elder.rows[0].name,
    adherence_percent: adherencePercent,
    delta_vs_last_week_percent: adherencePercent - lastWeekPercent,
    daily_adherence: dailyAdherence,
    hydration_cups_avg: hydrationAvg,
    hydration_cups_goal: elder.rows[0].water_goal_cups,
    active_movement_days: thisWeek.filter((day) => byDay.get(day)?.moved === true).length,
    pdf_download_url: `/api/elders/${elderId}/weekly-report/pdf`,
  };
}
