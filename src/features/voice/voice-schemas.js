import { z } from 'zod';

export const ALLOWED_VOICE_INTENTS = Object.freeze([
  'EMERGENCY',
  'LOG_DOSE',
  'CREATE_REMINDER',
  'CHECK_REMINDERS',
  'CHECK_APPOINTMENTS',
  'SYMPTOM_GUIDANCE',
  'FIND_HOSPITAL',
  'WAY_HOME',
  'CALL_FAMILY',
  'GENERAL_QUESTION',
]);

export const ALLOWED_INTENT_SET = new Set(ALLOWED_VOICE_INTENTS);

const speechRateUnion = z
  .union([z.literal(0.85), z.literal(1), z.literal(1.15), z.enum(['0.85', '1.0', '1', '1.15'])])
  .transform((val) => {
    const num = Number(val);
    if (num === 0.85) return '0.85';
    if (num === 1.15) return '1.15';
    return '1.0';
  });

export const voiceInteractSchema = z.object({
  transcript: z.string().trim().min(1).max(2000).optional(),
  voice_persona: z.enum(['warm', 'clear', 'family']).optional(),
  speech_rate: speechRateUnion.optional(),
  speech_speed: speechRateUnion.optional(),
  language: z.string().trim().min(2).max(16).default('ar'),
  session_id: z.string().trim().min(1).max(120).optional(),
  choice_id: z.string().trim().min(1).max(120).optional(),
});

export const voiceTtsSchema = z.object({
  text: z.string().trim().min(1).max(600),
  voice_persona: z.enum(['warm', 'clear', 'family']).optional(),
  speech_rate: speechRateUnion.optional(),
  speech_speed: speechRateUnion.optional(),
  lang: z.string().trim().min(2).max(16).optional(),
  language: z.string().trim().min(2).max(16).optional(),
});

export const updateVoiceSettingsSchema = z
  .object({
    voice_persona: z.enum(['warm', 'clear', 'family']).optional(),
    speech_speed: speechRateUnion.optional(),
    speech_rate: speechRateUnion.optional(),
  })
  .refine(
    (data) =>
      data.voice_persona !== undefined ||
      data.speech_speed !== undefined ||
      data.speech_rate !== undefined,
    {
      message: 'At least one of voice_persona or speech_speed/speech_rate is required',
    }
  );
