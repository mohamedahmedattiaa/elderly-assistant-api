import { getDirections } from './way-home-maps.js';

export function createWayHomeService({ directions = getDirections } = {}) {
  return {
    getRoute({ origin, destination, mode }) {
      return directions({ origin, destination, mode });
    },
  };
}
