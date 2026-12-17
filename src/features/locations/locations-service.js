import { EVENTS } from '../../infra/events.js';
import { createNoopSocketGateway } from '../../infra/socket.js';

import { locationError, parseHomeAddressInput, parseLocationInput } from './locations-schemas.js';

export function createLocationsService({
  repo,
  socket = createNoopSocketGateway(),
  now = () => new Date(),
}) {
  // The address is already saved; realtime fan-out must never fail the request.
  // Implementation decision: status `address_updated`, null mood, sent to the
  // elder and to caregivers with approved share_location consent.
  async function publishAddressUpdated(elderId) {
    const payload = {
      elder_id: elderId,
      status: 'address_updated',
      mood: null,
      updated_at: now().toISOString(),
    };

    try {
      socket.toElder(elderId, EVENTS.ELDER_STATUS_UPDATE, payload);

      for (const caregiverId of await repo.findLocationCaregiverIds(elderId)) {
        socket.toCaregiver(caregiverId, EVENTS.ELDER_STATUS_UPDATE, payload);
      }
    } catch (error) {
      console.error('[locations] Socket notification failed:', error.message);
    }
  }

  return {
    async getHomeAddress(elderId) {
      const home = await repo.findHomeAddress(elderId);

      if (!home) {
        throw locationError(404, 'ELDER_NOT_FOUND', 'Elder not found');
      }

      // The response shape is { home: {...} }; see the API documentation note.
      return { home };
    },

    // Only the elder's own update is announced; a caregiver's update is saved
    // without an elder_status_update event.
    async updateHomeAddress(elderId, body, { actorRole } = {}) {
      const update = parseHomeAddressInput(body);
      const home = await repo.updateHomeAddress(elderId, update);

      if (!home) {
        throw locationError(404, 'ELDER_NOT_FOUND', 'Elder not found');
      }

      if (actorRole === 'elder') {
        await publishAddressUpdated(elderId);
      }

      return { message: 'Home address updated successfully', home };
    },

    async logLocation(elderId, body) {
      const { lat, lng, databaseContext } = parseLocationInput(body);

      if (!(await repo.elderExists(elderId))) {
        throw locationError(404, 'ELDER_NOT_FOUND', 'Elder not found');
      }

      return repo.insertLocation({ elderId, lat, lng, databaseContext });
    },
  };
}
