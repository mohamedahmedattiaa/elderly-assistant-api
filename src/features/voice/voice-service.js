import { EVENTS } from '../../infra/events.js';
import { AppError } from '../../middleware/error-handler.js';
import { ALLOWED_INTENT_SET } from './voice-schemas.js';

function normalizeIntent(rawIntent) {
  if (typeof rawIntent === 'string') {
    const upper = rawIntent.trim().toUpperCase();
    if (ALLOWED_INTENT_SET.has(upper)) {
      return upper;
    }
  }
  return 'GENERAL_QUESTION';
}

function normalizeTimeToSql(time24h) {
  if (typeof time24h === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(time24h.trim())) {
    const val = time24h.trim();
    return val.length === 5 ? `${val}:00` : val;
  }
  return '09:00:00';
}

export function createVoiceService({ repo, fastApiClient, socket }) {
  async function emitToElderAndMedCaregivers(elderId, eventName, payload) {
    try {
      socket.toElder(elderId, eventName, payload);
      const caregiverIds = await repo.findCaregiverIdsForMedSync(elderId);
      for (const cgId of caregiverIds) {
        socket.toCaregiver(cgId, eventName, payload);
      }
    } catch (err) {
      console.error('[voice] socket emit failed:', err);
    }
  }

  return {
    async getVoiceSettings(elderId) {
      const profile = await repo.findElderVoiceProfile(elderId);
      if (!profile) {
        throw new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');
      }

      return {
        voice_persona: profile.voice_persona,
        speech_speed: profile.speech_speed,
        speech_rate: Number(profile.speech_speed),
      };
    },

    async updateVoiceSettings(elderId, { voicePersona, speechSpeed }) {
      const updated = await repo.updateElderVoiceSettings(elderId, {
        voicePersona,
        speechSpeed,
      });

      if (!updated) {
        throw new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');
      }

      return {
        voice_persona: updated.voice_persona,
        speech_speed: updated.speech_speed,
        speech_rate: Number(updated.speech_speed),
      };
    },

    async interact({
      elderId,
      transcript = null,
      audioFile = null,
      voicePersona = null,
      speechRate = null,
      language = 'ar',
    }) {
      if (!transcript && !audioFile) {
        throw new AppError(
          400,
          'VOICE_INPUT_REQUIRED',
          'يرجى إدخال نص أو إرسال ملف صوتي',
          'Either transcript text or audio_file is required'
        );
      }

      const profile = await repo.findElderVoiceProfile(elderId);
      if (!profile) {
        throw new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');
      }

      const effectivePersona = voicePersona || profile.voice_persona || 'warm';
      const effectiveRate = Number(speechRate || profile.speech_speed || '1.0');
      const elderContext = await repo.buildElderContext(elderId);

      const aiResponse = await fastApiClient.processVoice({
        userId: elderId,
        transcript,
        audioFile,
        voicePersona: effectivePersona,
        speechRate: effectiveRate,
        language,
        elderContext,
      });

      const intent = normalizeIntent(aiResponse.intent);
      const entities =
        aiResponse.entities && typeof aiResponse.entities === 'object' ? aiResponse.entities : {};
      const resolvedTranscript =
        (typeof aiResponse.transcript === 'string' && aiResponse.transcript.trim()) ||
        transcript ||
        '[audio]';
      const responseText =
        (typeof aiResponse.response_text === 'string' && aiResponse.response_text.trim()) ||
        'تم استلام رسالتك.';

      let doseLogged = Boolean(aiResponse.dose_logged);

      if (intent === 'LOG_DOSE') {
        const updatedReminder = await repo.logVoiceDose(elderId, {
          elderName: profile.name,
          reminderId: entities.reminder_id || null,
          medicationTitle: entities.medication || entities.title || null,
        });

        if (updatedReminder) {
          doseLogged = true;
          await emitToElderAndMedCaregivers(elderId, EVENTS.REMINDER_SYNCED, updatedReminder);

          if (
            updatedReminder.type === 'med' &&
            updatedReminder.remaining_pills != null &&
            Number(updatedReminder.remaining_pills) <= 5
          ) {
            await emitToElderAndMedCaregivers(elderId, EVENTS.LOW_STOCK_ALERT, {
              reminder_id: updatedReminder.reminder_id,
              elder_id: elderId,
              title: updatedReminder.title,
              remaining_pills: Number(updatedReminder.remaining_pills),
            });
          }
        }
      } else if (intent === 'CREATE_REMINDER') {
        const title = entities.medication || entities.title;
        if (typeof title === 'string' && title.trim()) {
          const created = await repo.createVoiceReminder(elderId, {
            title: title.trim(),
            scheduledTime: normalizeTimeToSql(entities.time_24h),
            dosage: entities.dosage || null,
          });
          if (created) {
            await emitToElderAndMedCaregivers(elderId, EVENTS.REMINDER_SYNCED, created);
          }
        }
      }

      await repo.insertVoiceInteraction({
        userId: elderId,
        transcript: resolvedTranscript,
        detectedIntent: intent,
        entities,
        responseText,
        voicePersona: effectivePersona,
      });

      return {
        transcript: resolvedTranscript,
        intent,
        entities,
        client_action: aiResponse.client_action ?? null,
        response_text: responseText,
        dose_logged: doseLogged,
        next_dose_time: aiResponse.next_dose_time ?? null,
        audio_url: null,
      };
    },

    async synthesizeTts({
      elderId,
      text,
      voicePersona = null,
      speechRate = null,
      language = 'ar',
    }) {
      const profile = await repo.findElderVoiceProfile(elderId);
      if (!profile) {
        throw new AppError(404, 'ELDER_NOT_FOUND', 'المسن غير موجود', 'Elder not found');
      }

      const effectivePersona = voicePersona || profile.voice_persona || 'warm';
      const effectiveRate = Number(speechRate || profile.speech_speed || '1.0');

      return fastApiClient.synthesizeTts({
        text,
        voicePersona: effectivePersona,
        speechRate: effectiveRate,
        language,
      });
    },
  };
}
