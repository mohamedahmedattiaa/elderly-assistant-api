import crypto from 'node:crypto';
import multer from 'multer';
import { AppError } from '../../middleware/error-handler.js';
import { validate } from '../../utils/validate.js';
import { updateVoiceSettingsSchema, voiceInteractSchema, voiceTtsSchema } from './voice-schemas.js';

const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const ALLOWED_AUDIO_TYPES = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/mpeg',
  'audio/ogg',
  'audio/webm',
  'audio/aac',
]);

export function createOptionalAudioUpload() {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_AUDIO_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => {
      if (!ALLOWED_AUDIO_TYPES.has(file.mimetype)) {
        return cb(
          new AppError(
            415,
            'UNSUPPORTED_MEDIA',
            'نوع الملف الصوتي غير مدعوم',
            'Unsupported audio file format'
          )
        );
      }
      return cb(null, true);
    },
  }).single('audio_file');

  return (req, res, next) => {
    if (!req.is('multipart/form-data')) {
      return next();
    }

    upload(req, res, (err) => {
      if (err) {
        if (err instanceof AppError) return next(err);
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(
            new AppError(
              413,
              'PAYLOAD_TOO_LARGE',
              'حجم الملف الصوتي يتجاوز الحد المسموح (5 ميجابايت)',
              'Audio file exceeds the 5 MB limit'
            )
          );
        }
        return next(
          new AppError(
            400,
            'INVALID_AUDIO_UPLOAD',
            'فشل رفع الملف الصوتي، استخدم الحقل audio_file',
            'Invalid audio upload; use field audio_file'
          )
        );
      }

      if (req.file?.buffer) {
        req.body = {
          ...(req.body || {}),
          _audio_sha256: crypto.createHash('sha256').update(req.file.buffer).digest('hex'),
        };
      }

      return next();
    });
  };
}

export function createVoiceController(service) {
  return {
    async interact(req, res, next) {
      try {
        const data = validate(voiceInteractSchema, req.body || {});
        const requestId = req.get('X-Request-Id') || crypto.randomUUID();
        const result = await service.interact({
          elderId: req.user.user_id,
          requestId,
          transcript: data.transcript ?? null,
          audioFile: req.file ?? null,
          voicePersona: data.voice_persona ?? null,
          speechRate: data.speech_rate ?? data.speech_speed ?? null,
          language: data.language,
          sessionId: data.session_id ?? null,
          choiceId: data.choice_id ?? null,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async tts(req, res, next) {
      try {
        const data = validate(voiceTtsSchema, req.body || {});
        const requestId = req.get('X-Request-Id') || crypto.randomUUID();
        const audio = await service.synthesizeTts({
          elderId: req.user.user_id,
          requestId,
          text: data.text,
          voicePersona: data.voice_persona ?? null,
          speechRate: data.speech_rate ?? data.speech_speed ?? null,
          lang: data.lang || data.language || 'ar',
        });
        res.setHeader('Content-Type', audio.contentType);
        if (audio.engine) res.setHeader('X-TTS-Engine', audio.engine);
        if (audio.style) res.setHeader('X-TTS-Style', audio.style);
        return res.status(200).send(audio.buffer);
      } catch (err) {
        return next(err);
      }
    },

    async getSettings(req, res, next) {
      try {
        const settings = await service.getVoiceSettings(req.user.user_id);
        return res.status(200).json(settings);
      } catch (err) {
        return next(err);
      }
    },

    async updateSettings(req, res, next) {
      try {
        const data = validate(updateVoiceSettingsSchema, req.body || {});
        const settings = await service.updateVoiceSettings(req.user.user_id, {
          voicePersona: data.voice_persona,
          speechSpeed: data.speech_speed ?? data.speech_rate,
        });
        return res.status(200).json(settings);
      } catch (err) {
        return next(err);
      }
    },
  };
}
