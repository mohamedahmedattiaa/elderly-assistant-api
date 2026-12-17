import test from 'node:test';
import assert from 'node:assert/strict';

import { getDirections } from '../src/features/way-home/way-home-maps.js';

// Encoded polyline for (38.5,-120.2) -> (40.7,-120.95) -> (43.252,-126.453)
// from Google's polyline documentation.
const POLYLINE = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';

function directionsResponse(language) {
  const ar = language === 'ar';
  return {
    status: 'OK',
    routes: [
      {
        overview_polyline: { points: POLYLINE },
        legs: [
          {
            distance: { value: 600 },
            duration: { value: 480 },
            steps: [
              {
                html_instructions: ar ? 'امشِ <b>للأمام</b>' : 'Walk <b>straight</b>',
                distance: { value: 100 },
                duration: { value: 120 },
              },
              {
                html_instructions: ar ? 'انعطف يمينًا' : 'Turn right',
                distance: { value: 500 },
                duration: { value: 360 },
              },
            ],
          },
        ],
      },
    ],
  };
}

async function withFetch(stub, fn) {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GOOGLE_MAPS_API_KEY;
  globalThis.fetch = stub;
  process.env.GOOGLE_MAPS_API_KEY = 'test-key';
  try {
    await fn();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
    else process.env.GOOGLE_MAPS_API_KEY = originalKey;
  }
}

const trip = {
  origin: { lat: 30.0842, lng: 31.3185 },
  destination: { lat: 30.0886, lng: 31.3219 },
  mode: 'walking',
};

test('getDirections requests Arabic and English routes and maps the documented response', async () => {
  const urls = [];
  await withFetch(
    async (url) => {
      urls.push(new URL(url));
      const language = new URL(url).searchParams.get('language');
      return { ok: true, json: async () => directionsResponse(language) };
    },
    async () => {
      const route = await getDirections(trip);

      assert.deepEqual(urls.map((u) => u.searchParams.get('language')).sort(), ['ar', 'en']);
      for (const url of urls) {
        assert.equal(url.searchParams.get('origin'), '30.0842,31.3185');
        assert.equal(url.searchParams.get('destination'), '30.0886,31.3219');
        assert.equal(url.searchParams.get('mode'), 'walking');
        assert.equal(url.searchParams.get('key'), 'test-key');
      }

      assert.equal(route.distance_meters, 600);
      assert.equal(route.duration_minutes, 8);
      assert.deepEqual(route.polyline[0], { lat: 38.5, lng: -120.2 });
      assert.equal(route.polyline.length, 3);
      assert.equal(route.steps.length, 2);
      assert.deepEqual(Object.keys(route.steps[0]), [
        'instruction_ar',
        'instruction_en',
        'sub_instruction_ar',
        'sub_instruction_en',
        'distance_meters',
        'minutes_remaining',
      ]);
      assert.equal(route.steps[0].instruction_ar, 'امشِ للأمام');
      assert.equal(route.steps[0].instruction_en, 'Walk straight');
      assert.equal(route.steps[0].minutes_remaining, 8);
      assert.equal(route.steps[1].minutes_remaining, 6);
    }
  );
});

test('getDirections maps provider failures to bilingual AppErrors', async () => {
  const cases = [
    [async () => ({ ok: false }), 502, 'MAPS_PROVIDER_ERROR'],
    [
      async () => ({ ok: true, json: async () => ({ status: 'ZERO_RESULTS' }) }),
      404,
      'ROUTE_NOT_FOUND',
    ],
    [
      async () => {
        throw new Error('network down');
      },
      502,
      'MAPS_PROVIDER_UNAVAILABLE',
    ],
  ];

  for (const [stub, status, code] of cases) {
    await withFetch(stub, async () => {
      await assert.rejects(getDirections(trip), (error) => {
        assert.equal(error.status, status);
        assert.equal(error.code, code);
        assert.ok(error.messageAr && error.messageAr !== error.messageEn);
        return true;
      });
    });
  }
});

test('getDirections reports a bilingual 503 when no API key is configured', async () => {
  const originalKey = process.env.GOOGLE_MAPS_API_KEY;
  delete process.env.GOOGLE_MAPS_API_KEY;
  try {
    await assert.rejects(getDirections(trip), (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'MAPS_SERVICE_NOT_CONFIGURED');
      assert.ok(error.messageAr && error.messageEn);
      return true;
    });
  } finally {
    if (originalKey !== undefined) process.env.GOOGLE_MAPS_API_KEY = originalKey;
  }
});
