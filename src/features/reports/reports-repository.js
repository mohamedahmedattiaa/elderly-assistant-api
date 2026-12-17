import { query as defaultQuery } from '../../infra/db.js';

// Read-only queries for the weekly report. SQL is unchanged from the original
// weekly-report.js; the query function is injectable for tests.
export function createReportsRepository({ query = defaultQuery } = {}) {
  return {
    findElderForReport(elderId) {
      return query('SELECT user_id, name, water_goal_cups FROM elder_user WHERE user_id = $1', [
        elderId,
      ]);
    },

    // One row per Cairo day in the window with the day's adherence, mood,
    // water and movement aggregates.
    findDailyCheckins(elderId, windowStart) {
      return query(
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
    },
  };
}
