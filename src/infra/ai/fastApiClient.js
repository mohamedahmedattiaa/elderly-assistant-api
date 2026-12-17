import crypto from 'node:crypto';
import { AppError } from '../../middleware/error-handler.js';

export const VOICE_TIMEOUT_MS = 8_000;
export const TTS_TIMEOUT_MS = 20_000;

function notConfiguredError() {
  return new AppError(
    503,
    'AI_SERVICE_NOT_CONFIGURED',
    'خدمة المساعد الذكي غير متاحة حالياً',
    'AI service is not configured'
  );
}

function aiUnavailableError() {
  return new AppError(
    503,
    'AI_UNAVAILABLE',
    'خدمة المساعد الذكي غير متاحة حالياً. حاول مرة أخرى',
    'AI service is currently unavailable'
  );
}

function ttsUnavailableError() {
  return new AppError(
    503,
    'TTS_UNAVAILABLE',
    'خدمة النطق الصوتي غير متاحة حالياً',
    'TTS service is currently unavailable'
  );
}

function timeoutError() {
  return new AppError(
    504,
    'AI_SERVICE_TIMEOUT',
    'انتهت مهلة الاتصال بخدمة المساعد الذكي. حاول مرة أخرى',
    'The AI service request timed out'
  );
}

export function createFastApiClient({
  config = () => ({
    url: process.env.AI_SERVICE_URL,
    key: process.env.SERVICE_KEY,
  }),
  fetchImpl = (...args) => fetch(...args),
  voiceTimeoutMs = VOICE_TIMEOUT_MS,
  ttsTimeoutMs = TTS_TIMEOUT_MS,
} = {}) {
  function requireConfig() {
    const { url, key } = config();
    if (!url || !key) {
      throw notConfiguredError();
    }
    return { baseUrl: url.replace(/\/+$/, ''), key };
  }

  return {
    async processVoice({
      userId,
      requestId = crypto.randomUUID(),
      transcript = null,
      audioFile = null,
      voicePersona = 'warm',
      speechRate = 1.0,
      language = 'ar',
      sessionId = null,
      choiceId = null,
      elderContext = {},
    }) {
      const { baseUrl, key } = requireConfig();
      const targetUrl = `${baseUrl}/ai/process-voice`;

      let headers = {
        'X-Service-Key': key,
        'X-Request-Id': requestId,
      };
      let body;

      if (audioFile) {
        const form = new FormData();
        form.set('audio_file', new Blob([audioFile.buffer], { type: audioFile.mimetype }), 'voice');
        form.set('request_id', String(requestId));
        form.set('user_id', String(userId));
        form.set('voice_persona', String(voicePersona));
        form.set('speech_rate', String(speechRate));
        form.set('language', String(language));
        form.set('elder_context', JSON.stringify(elderContext));
        if (transcript) form.set('transcript', String(transcript));
        if (sessionId) form.set('session_id', String(sessionId));
        if (choiceId) form.set('choice_id', String(choiceId));
        body = form;
      } else {
        headers = { ...headers, 'Content-Type': 'application/json' };
        body = JSON.stringify({
          request_id: requestId,
          user_id: userId,
          transcript,
          voice_persona: voicePersona,
          speech_rate: speechRate,
          language,
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(choiceId ? { choice_id: choiceId } : {}),
          elder_context: elderContext,
        });
      }

      let response;
      try {
        response = await fetchImpl(targetUrl, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(voiceTimeoutMs),
        });
      } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw timeoutError();
        }
        throw aiUnavailableError();
      }

      if (!response.ok) {
        throw aiUnavailableError();
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        throw aiUnavailableError();
      }

      if (!payload || typeof payload !== 'object') {
        throw aiUnavailableError();
      }

      return payload;
    },

    async synthesizeTts({
      userId,
      requestId = crypto.randomUUID(),
      text,
      voicePersona = 'warm',
      speechRate = 1.0,
      lang = 'ar',
    }) {
      const { baseUrl, key } = requireConfig();
      const targetUrl = `${baseUrl}/ai/tts`;

      let response;
      try {
        response = await fetchImpl(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Key': key,
            'X-Request-Id': requestId,
          },
          body: JSON.stringify({
            request_id: requestId,
            user_id: userId,
            text,
            voice_persona: voicePersona,
            speech_rate: speechRate,
            lang,
          }),
          signal: AbortSignal.timeout(ttsTimeoutMs),
        });
      } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw timeoutError();
        }
        throw ttsUnavailableError();
      }

      if (response.status === 501) {
        throw new AppError(
          501,
          'TTS_LANGUAGE_UNSUPPORTED',
          'اللغة غير مدعومة حالياً في التحويل الصوتي',
          'Requested TTS language is not supported; use on-device TTS'
        );
      }

      if (!response.ok) {
        throw ttsUnavailableError();
      }

      const arrayBuffer = await response.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        contentType: response.headers.get('content-type') || 'audio/wav',
        engine: response.headers.get('x-tts-engine') || null,
        style: response.headers.get('x-tts-style') || null,
      };
    },
  };
}
