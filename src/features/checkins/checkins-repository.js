import { query as defaultQuery } from '../../infra/db.js';

export function createCheckinsRepository({ query = defaultQuery } = {}) {
  return {
    async elderExists(elderId) {
      const result = await query('SELECT user_id FROM elder_user WHERE user_id = $1', [elderId]);

      return result.rows.length > 0;
    },

    async insertCheckin(elderId, data) {
      const result = await query(
        `INSERT INTO daily_checkin (
            user_id,
            mood,
            took_medicines,
            water_cups,
            walking_minutes,
            drank_water,
            moved_today
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING *`,
        [
          elderId,
          data.mood,
          data.took_medicines,
          data.water_cups,
          data.walking_minutes,
          data.drank_water,
          data.moved_today,
        ]
      );

      return result.rows[0];
    },

    async findDailySummaryCaregiverIds(elderId) {
      const result = await query(
        `SELECT caregiver_id
             FROM elder_caregiver_link
             WHERE user_id = $1
               AND consent_status = 'approved'
               AND caregiver_daily_summary = TRUE`,
        [elderId]
      );

      return result.rows.map((row) => row.caregiver_id);
    },
  };
}
