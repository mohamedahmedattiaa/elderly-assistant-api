import { query as defaultQuery } from '../../infra/db.js';

import { CATEGORY_TYPES } from './notifications-schemas.js';

// Notification visibility.
//   - Elder (no caregiverId): lists every row for the elder, unchanged, and
//     marks as read only the elder-wide rows (caregiver_id IS NULL).
//   - Caregiver (caregiverId): lists the elder-wide rows plus rows addressed to
//     that caregiver, and marks as read only rows addressed to them. A caregiver
//     never sees or changes another caregiver's rows or the elder-wide rows'
//     read state.
export function createNotificationsRepository({ query = defaultQuery } = {}) {
  return {
    async listForElder(elderId, category, { caregiverId } = {}) {
      const types = CATEGORY_TYPES[category];

      const values = [elderId];
      const conditions = ['user_id = $1'];

      if (caregiverId) {
        values.push(caregiverId);
        conditions.push(`(caregiver_id IS NULL OR caregiver_id = $${values.length})`);
      }

      if (types) {
        values.push(types);
        conditions.push(`type = ANY($${values.length}::varchar[])`);
      }

      const result = await query(
        `SELECT *
           FROM notification
           WHERE ${conditions.join('\n             AND ')}
           ORDER BY COALESCE(delivered_at, scheduled_time)
             DESC NULLS LAST`,
        values
      );

      return result.rows;
    },

    async markAllRead(elderId, { caregiverId } = {}) {
      const result = caregiverId
        ? await query(
            `UPDATE notification
       SET status = 'read'
       WHERE user_id = $1
         AND caregiver_id = $2
         AND status = 'unread'
       RETURNING notification_id`,
            [elderId, caregiverId]
          )
        : await query(
            `UPDATE notification
       SET status = 'read'
       WHERE user_id = $1
         AND caregiver_id IS NULL
         AND status = 'unread'
       RETURNING notification_id`,
            [elderId]
          );

      return result.rowCount;
    },
  };
}
