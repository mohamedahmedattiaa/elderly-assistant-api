import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { createFastApiClient } from '../src/infra/ai/fastApiClient.js';
import { EVENTS } from '../src/infra/events.js';
import { verifyAccessToken } from '../src/infra/jwt.js';
import { createRequireAuth } from '../src/middleware/auth.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import {
  createMeVoiceSettingsRouter,
  createVoiceRouter,
} from '../src/features/voice/voice-routes.js';
import { createVoiceService } from '../src/features/voice/voice-service.js';

function createSpySocket() {
  const emitted = [];
  return {
    emitted,
    io: null,
    toElder(elderId, event, payload) {
      emitted.push({ target: `elder:${elderId}`, event, payload });
    },
    toCaregiver(caregiverId, event, payload) {
      emitted.push({ target: `caregiver:${caregiverId}`, event, payload });
    },
    toRoom(room, event, payload) {
      emitted.push({ target: room, event, payload });
    },
    async close() {},
  };
}

function createInMemoryIdemStore() {
  const map = new Map();
  return {
    async acquireLock(key, value) {
      if (map.has(key)) return false;
      map.set(key, value);
      return true;
    },
    async get(key) {
      return map.get(key) ?? null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    async del(key) {
      map.delete(key);
    },
  };
}

function createVoiceTestHarness({ aiResponder, ttsResponder } = {}) {
  const elderId = crypto.randomUUID();
  const cgFatimaId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const medReminderId = crypto.randomUUID();

  const elderProfile = {
    user_id: elderId,
    name: 'الحجة نادية سعيد',
    voice_persona: 'warm',
    speech_speed: '1.0',
  };

  const reminders = [
    {
      reminder_id: medReminderId,
      user_id: elderId,
      type: 'med',
      title: 'ميتفورمين المساء',
      dosage: '500 ملغ',
      scheduled_time: '19:00:00',
      status: 'pending',
      remaining_pills: 5,
      logged_by: null,
      logged_by_name: null,
      completed_at: null,
    },
  ];

  const interactions = [];
  const socket = createSpySocket();
  const fastApiCalls = [];

  const repo = {
    async findElderVoiceProfile(id) {
      return id === elderId ? { ...elderProfile } : null;
    },
    async updateElderVoiceSettings(id, { voicePersona, speechSpeed }) {
      if (id !== elderId) return null;
      if (voicePersona !== undefined) elderProfile.voice_persona = voicePersona;
      if (speechSpeed !== undefined) elderProfile.speech_speed = speechSpeed;
      return { ...elderProfile };
    },
    async buildElderContext(id) {
      if (id !== elderId) return null;
      return {
        first_name: 'الحجة',
        primary_contact_name: 'Fatima Saeed',
        active_medications: reminders.map((r) => r.title),
        reminders: reminders.map((r) => ({
          reminder_id: r.reminder_id,
          title: r.title,
          dosage: r.dosage,
          scheduled_time: r.scheduled_time,
          status: r.status,
          remaining_pills: r.remaining_pills,
        })),
        contacts: [
          {
            contact_id: crypto.randomUUID(),
            name: 'Fatima Saeed',
            relation: 'Daughter',
            priority_order: 1,
          },
        ],
        next_visit: null,
      };
    },
    async insertVoiceInteraction(record) {
      const saved = { interaction_id: crypto.randomUUID(), ...record };
      interactions.push(saved);
      return saved;
    },
    async logVoiceDose(id, { elderName, reminderId, medicationTitle }) {
      if (id !== elderId) return null;
      const target = reminders.find(
        (r) =>
          (reminderId && r.reminder_id === reminderId) ||
          (medicationTitle && r.title === medicationTitle && r.status === 'pending')
      );
      if (!target || target.status === 'completed') return null;
      target.status = 'completed';
      target.logged_by = 'elder';
      target.logged_by_name = elderName;
      target.completed_at = new Date().toISOString();
      if (target.type === 'med' && target.remaining_pills != null) {
        target.remaining_pills = Math.max(0, target.remaining_pills - 1);
      }
      return { ...target };
    },
    async createVoiceReminder(id, { title, scheduledTime, dosage }) {
      const created = {
        reminder_id: crypto.randomUUID(),
        user_id: id,
        type: 'med',
        title,
        dosage,
        scheduled_time: scheduledTime,
        status: 'pending',
        remaining_pills: null,
      };
      reminders.push(created);
      return { ...created };
    },
    async findCaregiverIdsForMedSync(id) {
      return id === elderId ? [cgFatimaId] : [];
    },
  };

  const fastApiClient = {
    async processVoice(req) {
      fastApiCalls.push({ kind: 'processVoice', req });
      if (aiResponder) return aiResponder(req);
      return {
        transcript: req.transcript,
        intent: 'GENERAL_QUESTION',
        entities: {},
        client_action: null,
        response_text: 'صباح النور يا حجة نادية!',
        dose_logged: false,
        next_dose_time: null,
        audio_url: 'https://ai.example.com/ignored.mp3',
      };
    },
    async synthesizeTts(req) {
      fastApiCalls.push({ kind: 'tts', req });
      if (ttsResponder) return ttsResponder(req);
      return {
        buffer: Buffer.from('RIFF-WAV-AUDIO'),
        contentType: 'audio/wav',
      };
    },
  };

  const service = createVoiceService({ repo, fastApiClient, socket });

  const secret = 'demo-5-voice-test-secret-123456';
  const authMiddleware = createRequireAuth({
    verifyToken: (token) => verifyAccessToken(token, secret),
  });
  const idempotencyMiddleware = createIdempotencyMiddleware({
    store: createInMemoryIdemStore(),
  });

  const app = createApp({
    socket,
    voiceRouter: createVoiceRouter({
      socket,
      service,
      authMiddleware,
      idempotencyMiddleware,
    }),
    meVoiceSettingsRouter: createMeVoiceSettingsRouter({
      service,
      authMiddleware,
    }),
  });

  const sign = (userId, role) =>
    jwt.sign({ sub: userId, role, type: 'access' }, secret, { expiresIn: '15m' });

  return {
    app,
    service,
    socket,
    reminders,
    interactions,
    fastApiCalls,
    ids: { elderId, cgFatimaId, adminId, medReminderId },
    tokens: {
      elder: sign(elderId, 'elder'),
      family: sign(cgFatimaId, 'family'),
      admin: sign(adminId, 'admin'),
    },
  };
}

describe('DEMO-5: FastAPI client adapter', () => {
  it('throws 503 when AI_SERVICE_URL or SERVICE_KEY is missing and maps 501/502/504 errors cleanly', async () => {
    const unconfigured = createFastApiClient({ config: () => ({ url: '', key: '' }) });
    await assert.rejects(
      () => unconfigured.processVoice({ userId: 'u1', transcript: 'مرحبا' }),
      (err) => err.status === 503 && err.code === 'AI_SERVICE_NOT_CONFIGURED'
    );

    const timeoutClient = createFastApiClient({
      config: () => ({ url: 'https://ai.internal', key: 'secret-key' }),
      fetchImpl: async () => {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      },
    });
    await assert.rejects(
      () => timeoutClient.processVoice({ userId: 'u1', transcript: 'مرحبا' }),
      (err) => err.status === 504 && err.code === 'AI_SERVICE_TIMEOUT'
    );

    const badStatusClient = createFastApiClient({
      config: () => ({ url: 'https://ai.internal', key: 'secret-key' }),
      fetchImpl: async () => new Response('fail', { status: 500 }),
    });
    await assert.rejects(
      () => badStatusClient.processVoice({ userId: 'u1', transcript: 'مرحبا' }),
      (err) => err.status === 502 && err.code === 'AI_SERVICE_ERROR'
    );

    const unsupportedTtsClient = createFastApiClient({
      config: () => ({ url: 'https://ai.internal', key: 'secret-key' }),
      fetchImpl: async () => new Response('unsupported', { status: 501 }),
    });
    await assert.rejects(
      () => unsupportedTtsClient.synthesizeTts({ text: 'Hello', language: 'en' }),
      (err) => err.status === 501 && err.code === 'TTS_LANGUAGE_UNSUPPORTED'
    );
  });

  it('sends X-Service-Key for both JSON and multipart audio requests and returns WAV TTS audio', async () => {
    const calls = [];
    const client = createFastApiClient({
      config: () => ({ url: 'https://ai.internal/', key: 'svc-secret' }),
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (url.endsWith('/ai/tts')) {
          return new Response(Uint8Array.from([1, 2, 3]), {
            status: 200,
            headers: { 'content-type': 'audio/wav' },
          });
        }
        return Response.json({ intent: 'GENERAL_QUESTION', response_text: 'أهلاً' });
      },
    });

    await client.processVoice({
      userId: 'elder-1',
      transcript: 'صباح الخير',
      elderContext: { first_name: 'نادية' },
    });
    assert.equal(calls[0].url, 'https://ai.internal/ai/process-voice');
    assert.equal(calls[0].init.headers['X-Service-Key'], 'svc-secret');

    await client.processVoice({
      userId: 'elder-1',
      audioFile: { buffer: Buffer.from('wav-bytes'), mimetype: 'audio/wav' },
      elderContext: { first_name: 'نادية' },
    });
    assert.equal(calls[1].init.headers['X-Service-Key'], 'svc-secret');
    assert.ok(calls[1].init.body instanceof FormData);

    const tts = await client.synthesizeTts({ text: 'صباح الخير', voicePersona: 'clear' });
    assert.equal(calls[2].url, 'https://ai.internal/ai/tts');
    assert.equal(tts.contentType, 'audio/wav');
    assert.deepEqual([...tts.buffer], [1, 2, 3]);
  });
});

describe('DEMO-5: GET/PUT /api/me/voice-settings & POST /api/voice/tts', () => {
  it('enforces elder-only access, updates voice_persona and speech_speed, and streams WAV audio', async () => {
    const harness = createVoiceTestHarness();
    const server = harness.app.listen(0, '127.0.0.1');

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      // Family & Admin blocked (403)
      const familyGet = await fetch(`${base}/api/me/voice-settings`, {
        headers: { Authorization: `Bearer ${harness.tokens.family}` },
      });
      assert.equal(familyGet.status, 403);

      const adminGet = await fetch(`${base}/api/me/voice-settings`, {
        headers: { Authorization: `Bearer ${harness.tokens.admin}` },
      });
      assert.equal(adminGet.status, 403);

      // Elder GET & PUT settings
      const getRes = await fetch(`${base}/api/me/voice-settings`, {
        headers: { Authorization: `Bearer ${harness.tokens.elder}` },
      });
      assert.equal(getRes.status, 200);
      assert.deepEqual(await getRes.json(), {
        voice_persona: 'warm',
        speech_speed: '1.0',
        speech_rate: 1,
      });

      const putRes = await fetch(`${base}/api/me/voice-settings`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ voice_persona: 'clear', speech_rate: 0.85 }),
      });
      assert.equal(putRes.status, 200);
      assert.deepEqual(await putRes.json(), {
        voice_persona: 'clear',
        speech_speed: '0.85',
        speech_rate: 0.85,
      });

      // Empty PUT -> 400
      const badPut = await fetch(`${base}/api/me/voice-settings`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({}),
      });
      assert.equal(badPut.status, 400);

      // POST /api/voice/tts uses elder profile defaults and streams audio/wav
      const ttsRes = await fetch(`${base}/api/voice/tts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ text: 'صباح النور يا حجة نادية' }),
      });
      assert.equal(ttsRes.status, 200);
      assert.match(ttsRes.headers.get('content-type'), /audio\/wav/);
      assert.equal(await ttsRes.text(), 'RIFF-WAV-AUDIO');
      assert.equal(harness.fastApiCalls[0].req.voicePersona, 'clear');
      assert.equal(harness.fastApiCalls[0].req.speechRate, 0.85);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('DEMO-5: POST /api/voice/interact orchestration, DB side effects & idempotency', () => {
  it('handles LOG_DOSE (pill decrement + reminder_synced + low_stock_alert), omits phones from context, and replays Idempotency-Key', async () => {
    const harness = createVoiceTestHarness({
      aiResponder: (req) => ({
        transcript: req.transcript,
        intent: 'LOG_DOSE',
        entities: { medication: 'ميتفورمين المساء' },
        client_action: { type: 'LOG_DOSE', medication: 'ميتفورمين المساء' },
        response_text: 'سجلت جرعة ميتفورمين المساء.',
        dose_logged: false,
        next_dose_time: '8:00 ص',
        audio_url: 'https://should-be-nulled.example/a.mp3',
      }),
    });
    const server = harness.app.listen(0, '127.0.0.1');

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      // Missing transcript & audio -> 400 VOICE_INPUT_REQUIRED
      const emptyRes = await fetch(`${base}/api/voice/interact`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({}),
      });
      assert.equal(emptyRes.status, 400);
      assert.equal((await emptyRes.json()).error.code, 'VOICE_INPUT_REQUIRED');

      const res = await fetch(`${base}/api/voice/interact`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
          'Idempotency-Key': 'voice-dose-1',
        },
        body: JSON.stringify({ transcript: 'أخذت حبة ميتفورمين المساء' }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.intent, 'LOG_DOSE');
      assert.equal(body.dose_logged, true);
      assert.equal(body.audio_url, null);

      // No phone numbers passed inside elder_context
      const ctxJson = JSON.stringify(harness.fastApiCalls[0].req.elderContext);
      assert.equal(ctxJson.includes('+20'), false);
      assert.equal(ctxJson.includes('phone'), false);

      // Pill stock decremented from 5 -> 4 and low_stock_alert + reminder_synced emitted
      assert.equal(harness.reminders[0].remaining_pills, 4);
      assert.ok(
        harness.socket.emitted.some(
          (e) => e.event === EVENTS.REMINDER_SYNCED && e.target === `elder:${harness.ids.elderId}`
        )
      );
      assert.ok(
        harness.socket.emitted.some(
          (e) =>
            e.event === EVENTS.LOW_STOCK_ALERT &&
            e.target === `caregiver:${harness.ids.cgFatimaId}` &&
            e.payload.remaining_pills === 4
        )
      );
      assert.equal(harness.interactions.length, 1);

      // Replay with same Idempotency-Key returns cached response without calling FastAPI again
      const replay = await fetch(`${base}/api/voice/interact`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
          'Idempotency-Key': 'voice-dose-1',
        },
        body: JSON.stringify({ transcript: 'أخذت حبة ميتفورمين المساء' }),
      });
      assert.equal(replay.status, 200);
      assert.equal(replay.headers.get('x-idempotency-replayed'), 'true');
      assert.equal(harness.fastApiCalls.length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('handles CREATE_REMINDER + reminder_synced emit and logs EMERGENCY fast-path cleanly', async () => {
    let nextIntent = 'CREATE_REMINDER';
    const harness = createVoiceTestHarness({
      aiResponder: (req) =>
        nextIntent === 'CREATE_REMINDER'
          ? {
              transcript: req.transcript,
              intent: 'CREATE_REMINDER',
              entities: { medication: 'فيتامين د', time_24h: '17:00', dosage: '1000 IU' },
              client_action: { type: 'ADD_REMINDER' },
              response_text: 'حاضر يا حجة نادية، هفكرك بفيتامين د الساعة 5 مساءً.',
            }
          : {
              transcript: req.transcript,
              intent: 'EMERGENCY',
              entities: { urgency: 'high' },
              client_action: { type: 'OPEN_EMERGENCY' },
              response_text: 'جارٍ طلب المساعدة فوراً.',
            },
    });

    const createdRes = await harness.service.interact({
      elderId: harness.ids.elderId,
      transcript: 'ذكرني بفيتامين د الساعة 5 مساءً',
    });
    assert.equal(createdRes.intent, 'CREATE_REMINDER');
    assert.equal(harness.reminders.length, 2);
    assert.equal(harness.reminders[1].title, 'فيتامين د');
    assert.equal(harness.reminders[1].scheduled_time, '17:00:00');
    assert.ok(harness.socket.emitted.some((e) => e.event === EVENTS.REMINDER_SYNCED));

    nextIntent = 'EMERGENCY';
    const emergencyRes = await harness.service.interact({
      elderId: harness.ids.elderId,
      transcript: 'إلحقوني',
    });
    assert.equal(emergencyRes.intent, 'EMERGENCY');
    assert.deepEqual(emergencyRes.client_action, { type: 'OPEN_EMERGENCY' });
    assert.equal(harness.interactions.length, 2);
  });
});
