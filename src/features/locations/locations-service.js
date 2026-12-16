import { locationError, parseLocationInput } from './locations-schemas.js';

export function createLocationsService({ repo }) {
  return {
    async logLocation(elderId, body) {
      const { lat, lng, databaseContext } = parseLocationInput(body);

      if (!(await repo.elderExists(elderId))) {
        throw locationError(404, 'ELDER_NOT_FOUND', 'Elder not found');
      }

      return repo.insertLocation({ elderId, lat, lng, databaseContext });
    },
  };
}
