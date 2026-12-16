import { locationError, parseHomeAddressInput, parseLocationInput } from './locations-schemas.js';

export function createLocationsService({ repo }) {
  return {
    async getHomeAddress(elderId) {
      const home = await repo.findHomeAddress(elderId);

      if (!home) {
        throw locationError(404, 'ELDER_NOT_FOUND', 'Elder not found');
      }

      // The response shape is { home: {...} }; see the API documentation note.
      return { home };
    },

    async updateHomeAddress(elderId, body) {
      const update = parseHomeAddressInput(body);
      const home = await repo.updateHomeAddress(elderId, update);

      if (!home) {
        throw locationError(404, 'ELDER_NOT_FOUND', 'Elder not found');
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
