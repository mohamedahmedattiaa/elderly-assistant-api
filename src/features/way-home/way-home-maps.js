import { AppError } from '../../middleware/error-handler.js';

const DIRECTIONS_URL = 'https://maps.googleapis.com/maps/api/directions/json';

const MAPS_MESSAGES_AR = {
  MAPS_PROVIDER_ERROR: 'تعذر الحصول على المسار من خدمة الخرائط',
  ROUTE_NOT_FOUND: 'لم يتم العثور على مسار بين هذين الموقعين',
  MAPS_SERVICE_NOT_CONFIGURED: 'خدمة الخرائط غير مفعّلة حاليًا',
  INVALID_MAPS_RESPONSE: 'استجابة خدمة الخرائط غير مكتملة',
  MAPS_PROVIDER_UNAVAILABLE: 'خدمة الخرائط غير متاحة مؤقتًا',
};

function mapsError(status, code, message) {
  return new AppError(status, code, MAPS_MESSAGES_AR[code] || 'حدث خطأ في خدمة الخرائط', message);
}

function decodePolyline(encoded) {
  const points = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 0;
    shift = 0;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    lng += result & 1 ? ~(result >> 1) : result >> 1;

    points.push({
      lat: lat / 1e5,
      lng: lng / 1e5,
    });
  }

  return points;
}

function cleanInstruction(value = '') {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchDirections({ origin, destination, mode, language, apiKey }) {
  const params = new URLSearchParams({
    origin: `${origin.lat},${origin.lng}`,
    destination: `${destination.lat},${destination.lng}`,
    mode,
    language,
    key: apiKey,
  });

  const response = await fetch(`${DIRECTIONS_URL}?${params}`, {
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw mapsError(502, 'MAPS_PROVIDER_ERROR', 'Google Maps service request failed');
  }

  const data = await response.json();

  if (data.status === 'ZERO_RESULTS') {
    throw mapsError(404, 'ROUTE_NOT_FOUND', 'No route was found between these locations');
  }

  if (data.status !== 'OK' || !data.routes?.[0]) {
    throw mapsError(502, 'MAPS_PROVIDER_ERROR', 'Google Maps could not calculate this route');
  }

  return data.routes[0];
}

export async function getDirections({ origin, destination, mode }) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;

  if (!apiKey) {
    throw mapsError(
      503,
      'MAPS_SERVICE_NOT_CONFIGURED',
      'Google Maps Directions API is not configured'
    );
  }

  try {
    const [arabicRoute, englishRoute] = await Promise.all([
      fetchDirections({
        origin,
        destination,
        mode,
        language: 'ar',
        apiKey,
      }),
      fetchDirections({
        origin,
        destination,
        mode,
        language: 'en',
        apiKey,
      }),
    ]);

    const arabicLeg = arabicRoute.legs?.[0];
    const englishLeg = englishRoute.legs?.[0];

    if (!arabicLeg || !englishLeg) {
      throw mapsError(502, 'INVALID_MAPS_RESPONSE', 'Google Maps returned an incomplete route');
    }

    const arabicSteps = arabicLeg.steps || [];
    const englishSteps = englishLeg.steps || [];

    let remainingSeconds = arabicLeg.duration?.value || 0;

    const steps = arabicSteps.map((step, index) => {
      const englishStep = englishSteps[index] || {};
      const stepSeconds = step.duration?.value || 0;

      remainingSeconds = Math.max(0, remainingSeconds);

      const result = {
        instruction_ar: cleanInstruction(step.html_instructions),
        instruction_en: cleanInstruction(englishStep.html_instructions),
        sub_instruction_ar: '',
        sub_instruction_en: '',
        distance_meters: step.distance?.value || 0,
        minutes_remaining: Math.ceil(remainingSeconds / 60),
      };

      remainingSeconds -= stepSeconds;
      return result;
    });

    const encodedPolyline = arabicRoute.overview_polyline?.points;

    if (!encodedPolyline) {
      throw mapsError(502, 'INVALID_MAPS_RESPONSE', 'Google Maps did not return route coordinates');
    }

    return {
      distance_meters: arabicLeg.distance?.value || 0,
      duration_minutes: Math.ceil((arabicLeg.duration?.value || 0) / 60),
      polyline: decodePolyline(encodedPolyline),
      steps,
    };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }

    throw mapsError(
      502,
      'MAPS_PROVIDER_UNAVAILABLE',
      'Google Maps service is temporarily unavailable'
    );
  }
}
