import { query as defaultQuery } from '../../infra/db.js';

export function createLocationsRepository({ query = defaultQuery } = {}) {
  return {
    async elderExists(elderId) {
      const result = await query('SELECT user_id FROM elder_user WHERE user_id = $1', [elderId]);

      return result.rows.length > 0;
    },

    async findHomeAddress(elderId) {
      const result = await query(
        `SELECT user_id, home_address, home_latitude, home_longitude
         FROM elder_user
         WHERE user_id = $1`,
        [elderId]
      );

      return result.rows[0] || null;
    },

    // Updates only the supplied columns; the column names come from a fixed list.
    async updateHomeAddress(elderId, update) {
      const columns = ['home_address', 'home_latitude', 'home_longitude'].filter((column) =>
        Object.hasOwn(update, column)
      );
      const assignments = columns.map((column, index) => `${column} = $${index + 1}`);
      const values = columns.map((column) => update[column]);

      const result = await query(
        `UPDATE elder_user
         SET ${assignments.join(', ')}
         WHERE user_id = $${values.length + 1}
         RETURNING user_id, home_address, home_latitude, home_longitude`,
        [...values, elderId]
      );

      return result.rows[0] || null;
    },

    // Approved caregivers who may see the elder's location data.
    async findLocationCaregiverIds(elderId) {
      const result = await query(
        `SELECT caregiver_id
         FROM elder_caregiver_link
         WHERE user_id = $1
           AND consent_status = 'approved'
           AND share_location = TRUE`,
        [elderId]
      );

      return result.rows.map((row) => row.caregiver_id);
    },

    async insertLocation({ elderId, lat, lng, databaseContext }) {
      const result = await query(
        `INSERT INTO location_log (
          user_id,
          latitude,
          longitude,
          context
        )
        VALUES ($1, $2, $3, $4)
        RETURNING
          location_id,
          user_id,
          latitude,
          longitude,
          context,
          timestamp`,
        [elderId, lat, lng, databaseContext]
      );

      return result.rows[0];
    },
  };
}
