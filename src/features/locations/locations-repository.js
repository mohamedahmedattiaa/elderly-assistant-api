import { query as defaultQuery } from '../../infra/db.js';

export function createLocationsRepository({ query = defaultQuery } = {}) {
  return {
    async elderExists(elderId) {
      const result = await query('SELECT user_id FROM elder_user WHERE user_id = $1', [elderId]);

      return result.rows.length > 0;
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
