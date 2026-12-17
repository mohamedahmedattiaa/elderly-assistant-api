import { AppError } from '../../middleware/error-handler.js';

export const SCAN_TIMEOUT_MS = 20_000;
const SCAN_PATH = '/ai/scan-medication';
const RESULT_FIELDS = [
  'detected',
  'name_ar',
  'name_en',
  'strength',
  'form',
  'pills_per_box',
  'confidence',
];

function notConfigured() {
  return new AppError(
    503,
    'AI_SERVICE_NOT_CONFIGURED',
    'خدمة فحص الدواء غير متاحة حاليًا',
    'Medication scanning service is not available yet'
  );
}

function upstreamError() {
  return new AppError(
    502,
    'AI_SERVICE_ERROR',
    'تعذر فحص صورة الدواء. حاول مرة أخرى',
    'The medication scanning service returned an error'
  );
}

function timeoutError() {
  return new AppError(
    504,
    'AI_SERVICE_TIMEOUT',
    'انتهت مهلة فحص صورة الدواء. حاول مرة أخرى',
    'The medication scanning service timed out'
  );
}

// Forwards an in-memory image to the AI service and returns only the contracted
// fields. The image buffer is never written to disk or the database.
export function createScanService({
  config = () => ({
    url: process.env.AI_SERVICE_URL,
    key: process.env.SERVICE_KEY,
  }),
  fetchImpl = (...args) => fetch(...args),
  timeoutMs = SCAN_TIMEOUT_MS,
} = {}) {
  return {
    async scanMedicationBox(file) {
      const { url, key } = config();
      // Both settings are required; never make an unauthenticated service request.
      if (!url || !key) {
        throw notConfigured();
      }

      const form = new FormData();
      form.set('image', new Blob([file.buffer], { type: file.mimetype }), 'box');

      let response;
      try {
        response = await fetchImpl(`${url.replace(/\/+$/, '')}${SCAN_PATH}`, {
          method: 'POST',
          headers: { 'X-Service-Key': key },
          body: form,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          throw timeoutError();
        }
        throw upstreamError();
      }

      if (!response.ok) {
        throw upstreamError();
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        throw upstreamError();
      }

      if (!payload || typeof payload !== 'object' || typeof payload.detected !== 'boolean') {
        throw upstreamError();
      }

      const result = {};
      for (const field of RESULT_FIELDS) {
        if (Object.hasOwn(payload, field)) result[field] = payload[field];
      }
      return result;
    },
  };
}
