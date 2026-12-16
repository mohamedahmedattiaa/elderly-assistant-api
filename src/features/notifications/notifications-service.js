import { parseCategory } from './notifications-schemas.js';

// A caregiver is scoped to their own targeted rows; the elder is not.
const scopeFor = (actor) =>
  actor?.role === 'family' ? { caregiverId: actor.user_id } : { caregiverId: undefined };

export function createNotificationsService({ repo }) {
  return {
    async listNotifications(elderId, rawCategory, actor) {
      const category = parseCategory(rawCategory);

      return { notifications: await repo.listForElder(elderId, category, scopeFor(actor)) };
    },

    async markAllRead(elderId, actor) {
      const updatedCount = await repo.markAllRead(elderId, scopeFor(actor));

      return {
        message: 'Notifications marked as read',
        updated_count: updatedCount,
      };
    },
  };
}
