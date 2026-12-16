import { getDirections } from '../../infra/maps/googleMapsClient.js';

export function createWayHomeService({ directions = getDirections } = {}) {
  return {
    getRoute({ origin, destination, mode }) {
      return directions({ origin, destination, mode });
    },
  };
}
