import { query as defaultQuery } from '../../infra/db.js';

import { CATEGORY_TYPES } from './notifications-schemas.js';

export function createNotificationsRepository({ query = defaultQuery } = {}) {
  return {
    async listForElder(elderId, category) {
      const types = CATEGORY_TYPES[category];

      const result = types
        ? await query(
            `SELECT *
           FROM notification
           WHERE user_id = $1
             AND type = ANY($2::varchar[])
           ORDER BY COALESCE(delivered_at, scheduled_time)
             DESC NULLS LAST`,
            [elderId, types]
          )
        : await query(
            `SELECT *
           FROM notification
           WHERE user_id = $1
           ORDER BY COALESCE(delivered_at, scheduled_time)
             DESC NULLS LAST`,
            [elderId]
          );

      return result.rows;
    },

    async markAllRead(elderId) {
      const result = await query(
        `UPDATE notification
       SET status = 'read'
       WHERE user_id = $1
         AND status = 'unread'
       RETURNING notification_id`,
        [elderId]
      );

      return result.rowCount;
    },
  };
}
