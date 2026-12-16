import { EVENTS } from '../../infra/events.js';
import { createNoopSocketGateway } from '../../infra/socket.js';

import { checkinError, parseCheckinInput } from './checkins-schemas.js';

export function createCheckinsService({ repo, socket = createNoopSocketGateway() } = {}) {
  return {
    async createCheckin(elderId, body) {
      const data = parseCheckinInput(body);

      // Verify that the elder exists before inserting the check-in.
      if (!(await repo.elderExists(elderId))) {
        throw checkinError(404, 'ELDER_NOT_FOUND', 'Elder not found');
      }

      return repo.insertCheckin(elderId, data);
    },

    // The check-in is already saved; realtime fan-out must not turn it into a 500.
    async publishStatus(elderId, checkin) {
      const payload = {
        elder_id: elderId,
        status: 'checked_in',
        mood: checkin.mood,
        updated_at: checkin.created_at,
      };

      try {
        socket.toElder(elderId, EVENTS.ELDER_STATUS_UPDATE, payload);

        const caregiverIds = await repo.findDailySummaryCaregiverIds(elderId);

        for (const caregiverId of caregiverIds) {
          socket.toCaregiver(caregiverId, EVENTS.ELDER_STATUS_UPDATE, payload);
        }
      } catch (socketError) {
        console.error('[checkins] Socket notification failed:', socketError.message);
      }
    },
  };
}
