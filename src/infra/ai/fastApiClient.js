import { AppError } from '../../middleware/error-handler.js';

export const AI_TIMEOUT_MS = 20_000;

function notConfiguredError() {
  return new AppError(
    503,
    'AI_SERVICE_NOT_CONFIGURED',
    'خدمة المساعد الذكي غير متاحة حالياً',
    'AI service is not configured'
  );
}

function upstreamError() {
  return new AppError(
    502,
    'AI_SERVICE_ERROR',
    'تعذر التواصل مع خدمة المساعد الذكي. حاول مرة أخرى',
    'The AI service returned an invalid response'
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
  timeoutMs = AI_TIMEOUT_MS,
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
      transcript = null,
      audioFile = null,
      voicePersona = 'warm',
      speechRate = 1.0,
      language = 'ar',
      elderContext = {},
    }) {
      const { baseUrl, key } = requireConfig();
      const targetUrl = `${baseUrl}/ai/process-voice`;

      let headers = { 'X-Service-Key': key };
      let body;

      if (audioFile) {
        const form = new FormData();
        form.set('audio_file', new Blob([audioFile.buffer], { type: audioFile.mimetype }), 'voice');
        form.set('user_id', String(userId));
        form.set('voice_persona', String(voicePersona));
        form.set('speech_rate', String(speechRate));
        form.set('language', String(language));
        form.set('elder_context', JSON.stringify(elderContext));
        if (transcript) {
          form.set('transcript', String(transcript));
        }
        body = form;
      } else {
        headers = { ...headers, 'Content-Type': 'application/json' };
        body = JSON.stringify({
          user_id: userId,
          transcript,
          voice_persona: voicePersona,
          speech_rate: speechRate,
          language,
          elder_context: elderContext,
        });
      }

      let response;
      try {
        response = await fetchImpl(targetUrl, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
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

      if (!payload || typeof payload !== 'object') {
        throw upstreamError();
      }

      return payload;
    },

    async synthesizeTts({ text, voicePersona = 'warm', speechRate = 1.0, language = 'ar' }) {
      const { baseUrl, key } = requireConfig();
      const targetUrl = `${baseUrl}/ai/tts`;

      let response;
      try {
        response = await fetchImpl(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Key': key,
          },
          body: JSON.stringify({
            text,
            voice_persona: voicePersona,
            speech_rate: speechRate,
            language,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw timeoutError();
        }
        throw upstreamError();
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
        throw upstreamError();
      }

      const arrayBuffer = await response.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        contentType: response.headers.get('content-type') || 'audio/wav',
      };
    },
  };
}
