import { parseCategory } from './notifications-schemas.js';

export function createNotificationsService({ repo }) {
  return {
    async listNotifications(elderId, rawCategory) {
      const category = parseCategory(rawCategory);

      return { notifications: await repo.listForElder(elderId, category) };
    },

    async markAllRead(elderId) {
      const updatedCount = await repo.markAllRead(elderId);

      return {
        message: 'Notifications marked as read',
        updated_count: updatedCount,
      };
    },
  };
}
