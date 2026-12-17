import { TRAVEL_MODES, isUuid, parseCoordinate, wayHomeError } from './way-home-schemas.js';

export function createWayHomeController({ service }) {
  return {
    // Resolves the elder and validates the query. Order matters and is
    // unchanged: elder resolution, coordinates, then travel mode.
    parseRouteRequest(req, _res, next) {
      try {
        const {
          elder_id: requestedElderId,
          origin_lat,
          origin_lng,
          dest_lat,
          dest_lng,
          mode = 'walking',
        } = req.query;

        let elderId = requestedElderId;

        if (req.user.role === 'elder') {
          elderId = req.user.user_id;

          if (requestedElderId && requestedElderId !== elderId) {
            throw wayHomeError(403, 'FORBIDDEN', 'Elders can only request their own route');
          }
        } else if (req.user.role === 'family') {
          if (!elderId || !isUuid(elderId)) {
            throw wayHomeError(400, 'INVALID_ELDER_ID', 'A valid elder_id is required');
          }
        } else {
          throw wayHomeError(403, 'FORBIDDEN', 'Role is not allowed');
        }

        if (!isUuid(elderId)) {
          throw wayHomeError(400, 'INVALID_ELDER_ID', 'Invalid elder ID');
        }

        const coordinates = {
          origin: {
            lat: parseCoordinate(origin_lat, 'origin_lat', -90, 90),
            lng: parseCoordinate(origin_lng, 'origin_lng', -180, 180),
          },
          destination: {
            lat: parseCoordinate(dest_lat, 'dest_lat', -90, 90),
            lng: parseCoordinate(dest_lng, 'dest_lng', -180, 180),
          },
        };

        if (!TRAVEL_MODES.includes(mode)) {
          throw wayHomeError(400, 'INVALID_TRAVEL_MODE', 'Mode must be walking or driving');
        }

        req.wayHome = { elderId, ...coordinates, mode };
        return next();
      } catch (error) {
        return next(error);
      }
    },

    // Caregivers need an approved link with share_location for the elder in the query.
    requireLocationConsent(consentMiddleware) {
      return (req, res, next) =>
        req.user.role === 'family' ? consentMiddleware(req, res, next) : next();
    },

    async route(req, res, next) {
      try {
        const { origin, destination, mode } = req.wayHome;

        return res.json(await service.getRoute({ origin, destination, mode }));
      } catch (error) {
        return next(error);
      }
    },
  };
}
