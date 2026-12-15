import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { EVENTS } from '../src/infra/events.js';
import { verifyAccessToken } from '../src/infra/jwt.js';
import { escalationJobId, parseRedisConnection } from '../src/infra/jobs/sos-queue.js';
import { createRedisSocketEmitter } from '../src/infra/socket.js';
import { createRequireAuth } from '../src/middleware/auth.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { createRequireConsent } from '../src/middleware/rbac.js';
import {
  createEmergencyService,
  createNoopSosStateStore,
} from '../src/features/emergency-sos/emergency-service.js';
import {
  createEmergencyContactsRouter,
  createEmergencyRouter,
} from '../src/features/emergency-sos/emergency-routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

function createSpyQueue() {
  const scheduled = [];
  const cancelled = [];
  return {
    scheduled,
    cancelled,
    async scheduleEscalation(job) {
      scheduled.push(job);
      return job;
    },
    async cancelEscalations(eventId) {
      cancelled.push(eventId);
      return scheduled.filter((j) => j.eventId === eventId).length;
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

function createSosTestHarness({
  initialContacts,
  approvedCaregivers,
  delayMs = 12_000,
  rejectDeleteWithFk = false,
} = {}) {
  const elderId = crypto.randomUUID();
  const cgFatimaId = crypto.randomUUID();
  const cgTarekId = crypto.randomUUID();
  const cgMonaId = crypto.randomUUID();
  const cgUnlinkedId = crypto.randomUUID();
  const adminId = crypto.randomUUID();

  const elder = {
    user_id: elderId,
    name: 'Al-Hagah Nadia Saeed',
    phone: '+201000000001',
    home_address: 'Al-Agami, Alexandria, Egypt',
  };

  const caregiverNames = new Map([
    [cgFatimaId, 'Fatima Saeed'],
    [cgTarekId, 'Tarek Saeed'],
    [cgMonaId, 'Mona Saeed'],
  ]);

  let contacts = initialContacts || [
    {
      contact_id: crypto.randomUUID(),
      user_id: elderId,
      caregiver_id: cgFatimaId,
      priority_order: 1,
      name: 'Fatima Saeed',
      relation: 'Daughter',
      phone: '+201000000002',
      is_emergency_contact: true,
    },
    {
      contact_id: crypto.randomUUID(),
      user_id: elderId,
      caregiver_id: cgTarekId,
      priority_order: 2,
      name: 'Tarek Saeed',
      relation: 'Son',
      phone: '+201000000003',
      is_emergency_contact: true,
    },
    {
      contact_id: crypto.randomUUID(),
      user_id: elderId,
      caregiver_id: cgMonaId,
      priority_order: 3,
      name: 'Mona Saeed',
      relation: 'Daughter',
      phone: '+201000000004',
      is_emergency_contact: true,
    },
  ];

  const approvedSet = new Set(approvedCaregivers || [cgFatimaId, cgTarekId, cgMonaId]);
  const events = new Map();
  const actions = [];
  const notifications = [];
  const locations = [];

  const socket = createSpySocket();
  const sosQueue = createSpyQueue();
  const sosStateStore = createNoopSosStateStore();

  const repo = {
    async lockElderRow(_client, id) {
      return id === elderId ? elder : null;
    },
    async findActiveEventForElder(id) {
      return (
        [...events.values()].find(
          (e) => e.user_id === id && (e.status === 'active' || e.status === 'acknowledged')
        ) || null
      );
    },
    async findActiveEventForCaregiver(cgId, targetElderId) {
      if (!approvedSet.has(cgId)) return null;
      return (
        [...events.values()].find(
          (e) =>
            (!targetElderId || e.user_id === targetElderId) &&
            (e.status === 'active' || e.status === 'acknowledged')
        ) || null
      );
    },
    async findEventById(eventId) {
      return events.get(eventId) || null;
    },
    async lockEventById(_client, eventId) {
      return events.get(eventId) || null;
    },
    async createEmergencyEvent(
      _client,
      { userId, triggerSource, latitude, longitude, address, triggeredAt }
    ) {
      const event = {
        event_id: crypto.randomUUID(),
        user_id: userId,
        acknowledged_by_caregiver_id: null,
        trigger_source: triggerSource,
        latitude,
        longitude,
        address,
        status: 'active',
        responded_by_name: null,
        triggered_at: triggeredAt || new Date().toISOString(),
        acknowledged_at: null,
        resolved_at: null,
      };
      events.set(event.event_id, event);
      return event;
    },
    async logSosLocation(_client, loc) {
      locations.push(loc);
    },
    async updateEmergencyEventStatus(
      _client,
      { eventId, status, acknowledgedByCaregiverId, respondedByName, acknowledgedAt, resolvedAt }
    ) {
      const event = events.get(eventId);
      if (!event) return null;
      event.status = status;
      if (acknowledgedByCaregiverId) {
        event.acknowledged_by_caregiver_id = acknowledgedByCaregiverId;
      }
      if (respondedByName) {
        event.responded_by_name = respondedByName;
      }
      if (status === 'acknowledged') {
        event.acknowledged_at = acknowledgedAt || new Date().toISOString();
      }
      if (status === 'resolved' || status === 'cancelled_by_elder') {
        event.resolved_at = resolvedAt || new Date().toISOString();
      }
      return { ...event };
    },
    async insertEmergencyAction(_client, { eventId, contactId, priorityStep, actionType, status }) {
      const action = {
        action_id: crypto.randomUUID(),
        event_id: eventId,
        contact_id: contactId,
        priority_step: priorityStep,
        action_type: actionType,
        status,
        attempted_at: new Date().toISOString(),
      };
      actions.push(action);
      return action;
    },
    async markStepActionsNoAnswer(_client, { eventId, priorityStep }) {
      for (const a of actions) {
        if (a.event_id === eventId && a.priority_step === priorityStep && a.status === 'sent') {
          a.status = 'no_answer';
        }
      }
    },
    async markLatestActionAck(_client, { eventId, caregiverId }) {
      const cgContactIds = new Set(
        contacts.filter((c) => c.caregiver_id === caregiverId).map((c) => c.contact_id)
      );
      for (const a of actions) {
        if (a.event_id === eventId && cgContactIds.has(a.contact_id) && a.status === 'sent') {
          a.status = 'ack';
        }
      }
    },
    async listActionsForEvent(eventId) {
      return actions
        .filter((a) => a.event_id === eventId)
        .map((a) => {
          const contact = contacts.find((c) => c.contact_id === a.contact_id);
          return {
            ...a,
            contact_name: contact?.name || null,
            contact_relation: contact?.relation || null,
            contact_phone: contact?.phone || null,
            caregiver_id: contact?.caregiver_id || null,
          };
        });
    },
    async insertSosNotification(_client, notif) {
      notifications.push(notif);
    },
    async findApprovedCaregiverIdsForSos(id) {
      return id === elderId ? [...approvedSet] : [];
    },
    async hasApprovedSosConsent(targetElderId, cgId) {
      return targetElderId === elderId && approvedSet.has(cgId);
    },
    async findCaregiverNameById(cgId) {
      return caregiverNames.get(cgId) || null;
    },
    async listActiveEventsForRecovery() {
      return [...events.values()]
        .filter((e) => e.status === 'active')
        .map((e) => {
          const evActions = actions.filter((a) => a.event_id === e.event_id);
          const last = evActions[evActions.length - 1];
          return {
            event_id: e.event_id,
            user_id: e.user_id,
            triggered_at: e.triggered_at,
            last_step: last?.priority_step ?? null,
            last_attempted_at: last?.attempted_at ?? null,
          };
        });
    },
    async listEmergencyContacts(id) {
      return contacts
        .filter((c) => c.user_id === id)
        .sort((a, b) => a.priority_order - b.priority_order);
    },
    async listActiveEmergencyContacts(id) {
      return contacts
        .filter((c) => c.user_id === id && c.is_emergency_contact)
        .sort((a, b) => a.priority_order - b.priority_order);
    },
    async lockEmergencyContacts(_client, id) {
      return contacts
        .filter((c) => c.user_id === id)
        .sort((a, b) => a.priority_order - b.priority_order);
    },
    async createEmergencyContact(
      _client,
      { elderId: id, caregiverId, priorityOrder, name, relation, phone, isEmergencyContact }
    ) {
      const created = {
        contact_id: crypto.randomUUID(),
        user_id: id,
        caregiver_id: caregiverId,
        priority_order: priorityOrder,
        name,
        relation,
        phone,
        is_emergency_contact: isEmergencyContact,
      };
      contacts.push(created);
      return created;
    },
    async deleteEmergencyContact(_client, { elderId: id, contactId }) {
      if (rejectDeleteWithFk) {
        const err = new Error('foreign key violation');
        err.code = '23503';
        throw err;
      }
      const idx = contacts.findIndex((c) => c.user_id === id && c.contact_id === contactId);
      if (idx === -1) return null;
      const [removed] = contacts.splice(idx, 1);
      return removed;
    },
    async reorderEmergencyContacts(_client, { elderId: id, orderedContactIds }) {
      for (let i = 0; i < orderedContactIds.length; i += 1) {
        const target = contacts.find(
          (c) => c.user_id === id && c.contact_id === orderedContactIds[i]
        );
        if (target) target.priority_order = i + 1;
      }
      return contacts
        .filter((c) => c.user_id === id)
        .sort((a, b) => a.priority_order - b.priority_order);
    },
  };

  const service = createEmergencyService({
    repo,
    socket,
    sosQueue,
    sosStateStore,
    withTransaction: async (fn) => fn({}),
    escalationDelayMs: delayMs,
  });

  const secret = 'demo-4-sos-test-secret-123456';
  const authMiddleware = createRequireAuth({
    verifyToken: (token) => verifyAccessToken(token, secret),
  });
  const consentMiddleware = createRequireConsent({
    async findApprovedLink(targetElderId, cgId) {
      if (targetElderId !== elderId || !approvedSet.has(cgId)) return null;
      return {
        user_id: elderId,
        caregiver_id: cgId,
        consent_status: 'approved',
        share_meds: true,
        share_sos: true,
        share_location: true,
      };
    },
  });
  const idempotencyMiddleware = createIdempotencyMiddleware({
    store: createInMemoryIdemStore(),
  });

  const app = createApp({
    socket,
    sosQueue,
    emergencyRouter: createEmergencyRouter({
      service,
      socket,
      sosQueue,
      authMiddleware,
      idempotencyMiddleware,
    }),
    emergencyContactsRouter: createEmergencyContactsRouter({
      service,
      socket,
      sosQueue,
      authMiddleware,
      consentMiddleware,
    }),
  });

  const sign = (userId, role) =>
    jwt.sign({ sub: userId, role, type: 'access' }, secret, { expiresIn: '15m' });

  return {
    app,
    service,
    repo,
    socket,
    sosQueue,
    sosStateStore,
    events,
    actions,
    notifications,
    locations,
    getContacts: () => contacts,
    setContacts: (next) => {
      contacts = next;
    },
    ids: {
      elderId,
      cgFatimaId,
      cgTarekId,
      cgMonaId,
      cgUnlinkedId,
      adminId,
    },
    tokens: {
      elder: sign(elderId, 'elder'),
      fatima: sign(cgFatimaId, 'family'),
      tarek: sign(cgTarekId, 'family'),
      mona: sign(cgMonaId, 'family'),
      unlinked: sign(cgUnlinkedId, 'family'),
      admin: sign(adminId, 'admin'),
    },
  };
}

describe('DEMO-4: BullMQ helpers, Socket emitter guard, env & migration 002', () => {
  it('generates colon-free BullMQ jobIds and parses Redis URLs safely', () => {
    const id = escalationJobId('evt-123', 2);
    assert.equal(id, 'sos-evt-123-step-2');
    assert.equal(id.includes(':'), false);

    const conn = parseRedisConnection('rediss://alice:s3cr3t@redis.example.com:6380/2');
    assert.equal(conn.host, 'redis.example.com');
    assert.equal(conn.port, 6380);
    assert.equal(conn.username, 'alice');
    assert.equal(conn.password, 's3cr3t');
    assert.equal(conn.db, 2);
    assert.deepEqual(conn.tls, {});
    assert.equal(conn.maxRetriesPerRequest, null);
  });

  it('rejects unregistered event names in createRedisSocketEmitter', () => {
    const published = [];
    const fakeRedis = {
      publish(channel, msg) {
        published.push({ channel, msg });
      },
    };
    const emitter = createRedisSocketEmitter(fakeRedis);

    assert.throws(() => emitter.toElder('u1', 'safe_arrival', {}), /Unknown Socket.io event/);
    assert.equal(published.length, 0);
  });

  it('validates SOS_ESCALATION_DELAY_MS and SOS_INLINE_WORKER in env.js', () => {
    const env = parseEnv({
      DATABASE_URL: 'postgresql://rafiq:pass@localhost:5432/rafiq_demo',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-access-secret-123456',
      JWT_REFRESH_SECRET: 'test-refresh-secret-123456',
      SOS_ESCALATION_DELAY_MS: '500',
      SOS_INLINE_WORKER: 'true',
    });

    assert.equal(env.SOS_ESCALATION_DELAY_MS, 500);
    assert.equal(env.SOS_INLINE_WORKER, true);
  });

  it('adds DEFERRABLE INITIALLY DEFERRED in 002 migration with zero new tables', async () => {
    const sqlPath = path.resolve(__dirname, '../db/migrations/002_deferrable_contact_priority.sql');
    const sql = await fs.readFile(sqlPath, 'utf8');
    assert.match(sql, /DEFERRABLE INITIALLY DEFERRED/i);
    assert.equal(/CREATE TABLE/i.test(sql), false);
  });
});

describe('DEMO-4: SOS trigger, direct bypass, idempotency & RBAC', () => {
  it('triggers SOS directly (voice/button), alerts Priority 1 Fatima, schedules 12s job, and deduplicates active SOS', async () => {
    const harness = createSosTestHarness();
    const server = harness.app.listen(0, '127.0.0.1');

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      // Non-elder & admin blocked (403)
      const familyTrigger = await fetch(`${base}/api/emergency/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.fatima}`,
        },
        body: JSON.stringify({ lat: 31.0956, lng: 29.7604 }),
      });
      assert.equal(familyTrigger.status, 403);

      const adminTrigger = await fetch(`${base}/api/emergency/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.admin}`,
        },
        body: JSON.stringify({}),
      });
      assert.equal(adminTrigger.status, 403);

      // Voice-triggered SOS (Decision D7 direct bypass; accepts optional ai_event)
      const triggerRes = await fetch(`${base}/api/emergency/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
          'Idempotency-Key': 'sos-voice-key-1',
        },
        body: JSON.stringify({
          lat: 31.0956,
          lng: 29.7604,
          source: 'voice',
          ai_event: { intent: 'EMERGENCY', urgency: 'high' },
        }),
      });
      assert.equal(triggerRes.status, 201);
      const created = await triggerRes.json();
      assert.equal(created.status, 'active');
      assert.equal(created.active_priority_order, 1);
      assert.equal(created.already_active, false);

      // Foreground GPS logged (OOS-2) + Priority 1 action & notification logged
      assert.equal(harness.locations.length, 1);
      assert.equal(harness.actions.length, 1);
      assert.equal(harness.actions[0].priority_step, 1);
      assert.equal(harness.notifications.length, 1);

      // Emitted alert_triggered to Fatima + Nadia (zero dial/123)
      const alertTargets = harness.socket.emitted
        .filter((e) => e.event === EVENTS.ALERT_TRIGGERED)
        .map((e) => e.target);
      assert.ok(alertTargets.includes(`elder:${harness.ids.elderId}`));
      assert.ok(alertTargets.includes(`caregiver:${harness.ids.cgFatimaId}`));
      assert.equal(
        harness.socket.emitted.some((e) => e.target.includes('123')),
        false
      );

      // 12s BullMQ delayed job scheduled for Priority 2 (Tarek)
      assert.equal(harness.sosQueue.scheduled.length, 1);
      assert.deepEqual(harness.sosQueue.scheduled[0], {
        eventId: created.event_id,
        userId: harness.ids.elderId,
        fromPriority: 1,
        toPriority: 2,
        exhausted: false,
        delayMs: 12_000,
      });

      // Duplicate SOS without same Idempotency-Key returns existing active event (200) without re-scheduling
      const dupRes = await fetch(`${base}/api/emergency/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
          'Idempotency-Key': 'sos-voice-key-2',
        },
        body: JSON.stringify({ source: 'button' }),
      });
      assert.equal(dupRes.status, 200);
      const dupBody = await dupRes.json();
      assert.equal(dupBody.already_active, true);
      assert.equal(dupBody.event_id, created.event_id);
      assert.equal(harness.sosQueue.scheduled.length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('DEMO-4: 12s sequential escalation, gaps, DB state-guard & recovery', () => {
  it('escalates 1. Fatima -> 2. Tarek -> 3. Mona -> all_contacts_exhausted sequentially', async () => {
    const harness = createSosTestHarness();
    const created = await harness.service.triggerSos({
      elderId: harness.ids.elderId,
      lat: 31.0956,
      lng: 29.7604,
      source: 'button',
    });

    // Step 2: Fatima -> Tarek
    const step2 = await harness.service.processEscalationStep(harness.sosQueue.scheduled[0]);
    assert.equal(step2.skipped, false);
    assert.equal(step2.to_priority, 2);
    assert.equal(harness.actions[0].status, 'no_answer');
    assert.equal(harness.actions[1].priority_step, 2);

    const esc2 = harness.socket.emitted.find(
      (e) => e.event === EVENTS.EMERGENCY_ESCALATED && e.payload.to_priority === 2
    );
    assert.ok(esc2);
    assert.equal(esc2.payload.from_priority, 1);
    assert.equal(harness.sosQueue.scheduled[1].toPriority, 3);
    assert.equal(harness.sosQueue.scheduled[1].exhausted, false);

    // Step 3: Tarek -> Mona
    const step3 = await harness.service.processEscalationStep(harness.sosQueue.scheduled[1]);
    assert.equal(step3.to_priority, 3);
    assert.equal(harness.actions[1].status, 'no_answer');
    assert.equal(harness.actions[2].priority_step, 3);
    assert.equal(harness.sosQueue.scheduled[2].exhausted, true);

    // Step 4: Mona -> all_contacts_exhausted
    const step4 = await harness.service.processEscalationStep(harness.sosQueue.scheduled[2]);
    assert.equal(step4.exhausted, true);
    assert.equal(harness.actions[2].status, 'no_answer');
    assert.ok(harness.socket.emitted.some((e) => e.event === EVENTS.ALL_CONTACTS_EXHAUSTED));

    // Active recovery reflects exhausted state
    const recovered = await harness.service.getActive({
      actor: { user_id: harness.ids.elderId, role: 'elder' },
    });
    assert.equal(recovered.active, true);
    assert.equal(recovered.event.event_id, created.event_id);
    assert.equal(recovered.event.all_contacts_exhausted, true);
    assert.equal(recovered.event.actions.length, 3);
  });

  it('handles priority slot gaps (1 -> 3) and aborts via DB state-guard when no longer active', async () => {
    const harness = createSosTestHarness();
    const [fatima, , mona] = harness.getContacts();
    harness.setContacts([fatima, mona]); // Only priorities 1 and 3 exist

    const created = await harness.service.triggerSos({ elderId: harness.ids.elderId });
    assert.equal(harness.sosQueue.scheduled[0].toPriority, 3);

    const step = await harness.service.processEscalationStep(harness.sosQueue.scheduled[0]);
    assert.equal(step.to_priority, 3);

    // Simulate Fatima acknowledging right before exhausted job runs
    await harness.service.updateStatus({
      eventId: created.event_id,
      actor: { user_id: harness.ids.cgFatimaId, role: 'family' },
      status: 'acknowledged',
    });

    const emittedCountBefore = harness.socket.emitted.length;
    const scheduledCountBefore = harness.sosQueue.scheduled.length;

    // In-flight BullMQ job hits DB state-guard and aborts silently
    const guardResult = await harness.service.processEscalationStep({
      eventId: created.event_id,
      fromPriority: 3,
      toPriority: null,
      exhausted: true,
    });
    assert.equal(guardResult.skipped, true);
    assert.equal(guardResult.reason, 'acknowledged');
    assert.equal(harness.socket.emitted.length, emittedCountBefore);
    assert.equal(harness.sosQueue.scheduled.length, scheduledCountBefore);
  });

  it('recovers overdue active events on worker startup (recoverOverdueEscalations)', async () => {
    const harness = createSosTestHarness({ delayMs: 12_000 });
    const event = await harness.repo.createEmergencyEvent(null, {
      userId: harness.ids.elderId,
      triggerSource: 'button',
      triggeredAt: new Date(Date.now() - 20_000).toISOString(),
    });
    const [fatima] = harness.getContacts();
    await harness.repo.insertEmergencyAction(null, {
      eventId: event.event_id,
      contactId: fatima.contact_id,
      priorityStep: 1,
      actionType: 'socket',
      status: 'sent',
    });
    // Backdate action attempted_at by 20s so it's overdue
    harness.actions[0].attempted_at = new Date(Date.now() - 20_000).toISOString();

    const recovered = await harness.service.recoverOverdueEscalations();
    assert.equal(recovered, 1);
    assert.equal(harness.sosQueue.scheduled.length, 1);
    assert.equal(harness.sosQueue.scheduled[0].delayMs, 0);
    assert.equal(harness.sosQueue.scheduled[0].toPriority, 2);
  });
});

describe('DEMO-4: PATCH status transitions, BullMQ cancellation & GET recovery routes', () => {
  it('halts BullMQ jobs on acknowledged/cancelled_by_elder, enforces transition races, and recovers state via HTTP', async () => {
    const harness = createSosTestHarness();
    const server = harness.app.listen(0, '127.0.0.1');

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      // 1. Trigger SOS
      const triggerRes = await fetch(`${base}/api/emergency/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ lat: 31.0956, lng: 29.7604 }),
      });
      const { event_id: eventId } = await triggerRes.json();

      // Elder cannot acknowledge (403)
      const elderAck = await fetch(`${base}/api/emergency/${eventId}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ status: 'acknowledged' }),
      });
      assert.equal(elderAck.status, 403);

      // Unlinked caregiver cannot acknowledge (403)
      const unlinkedAck = await fetch(`${base}/api/emergency/${eventId}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.unlinked}`,
        },
        body: JSON.stringify({ status: 'acknowledged' }),
      });
      assert.equal(unlinkedAck.status, 403);

      // Fatima acknowledges -> cancels BullMQ jobs + emits emergency_acknowledged
      const ackRes = await fetch(`${base}/api/emergency/${eventId}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.fatima}`,
        },
        body: JSON.stringify({
          status: 'acknowledged',
          responder_lat: 31.1,
          responder_lng: 29.77,
        }),
      });
      assert.equal(ackRes.status, 200);
      const ackBody = await ackRes.json();
      assert.equal(ackBody.status, 'acknowledged');
      assert.equal(ackBody.responded_by_name, 'Fatima Saeed');
      assert.equal(ackBody.escalation_halted, true);
      assert.deepEqual(harness.sosQueue.cancelled, [eventId]);
      assert.ok(
        harness.socket.emitted.some(
          (e) =>
            e.event === EVENTS.EMERGENCY_ACKNOWLEDGED && e.payload.responder_name === 'Fatima Saeed'
        )
      );

      // Race check: elder cancelling after acknowledged returns 409 INVALID_EMERGENCY_TRANSITION
      const raceCancel = await fetch(`${base}/api/emergency/${eventId}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ status: 'cancelled_by_elder' }),
      });
      assert.equal(raceCancel.status, 409);

      // GET /api/emergency/active recovers acknowledged state across socket drop/restart
      const activeRes = await fetch(`${base}/api/emergency/active`, {
        headers: { Authorization: `Bearer ${harness.tokens.elder}` },
      });
      assert.equal(activeRes.status, 200);
      const activeBody = await activeRes.json();
      assert.equal(activeBody.active, true);
      assert.equal(activeBody.event.event_id, eventId);
      assert.equal(activeBody.event.status, 'acknowledged');
      assert.equal(activeBody.event.responder_lat, 31.1);

      // Unlinked caregiver blocked from GET /:eventId (403); Admin blocked (403)
      const unlinkedGet = await fetch(`${base}/api/emergency/${eventId}`, {
        headers: { Authorization: `Bearer ${harness.tokens.unlinked}` },
      });
      assert.equal(unlinkedGet.status, 403);

      const adminGet = await fetch(`${base}/api/emergency/${eventId}`, {
        headers: { Authorization: `Bearer ${harness.tokens.admin}` },
      });
      assert.equal(adminGet.status, 403);

      // Resolve event -> clears active state
      const resolveRes = await fetch(`${base}/api/emergency/${eventId}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ status: 'resolved' }),
      });
      assert.equal(resolveRes.status, 200);
      assert.ok(harness.socket.emitted.some((e) => e.event === EVENTS.EMERGENCY_RESOLVED));

      const afterResolveActive = await fetch(`${base}/api/emergency/active`, {
        headers: { Authorization: `Bearer ${harness.tokens.elder}` },
      });
      const afterResolveBody = await afterResolveActive.json();
      assert.equal(afterResolveBody.active, false);
      assert.equal(afterResolveBody.event, null);

      // New SOS cancelled_by_elder stops BullMQ immediately and emits emergency_cancelled
      const trig2 = await fetch(`${base}/api/emergency/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({}),
      });
      const { event_id: eventId2 } = await trig2.json();

      const cancelRes = await fetch(`${base}/api/emergency/${eventId2}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ status: 'cancelled_by_elder' }),
      });
      assert.equal(cancelRes.status, 200);
      assert.ok(harness.sosQueue.cancelled.includes(eventId2));
      assert.ok(harness.socket.emitted.some((e) => e.event === EVENTS.EMERGENCY_CANCELLED));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('DEMO-4: Emergency contacts CRUD, 409 last-contact guard & priority reorder', () => {
  it('supports GET, POST (slot reuse + max 3), PUT /order, and DELETE 409 guard', async () => {
    const harness = createSosTestHarness();
    const server = harness.app.listen(0, '127.0.0.1');

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      const elderId = harness.ids.elderId;

      // GET ordered 1 -> 2 -> 3
      const listRes = await fetch(`${base}/api/elders/${elderId}/emergency-contacts`, {
        headers: { Authorization: `Bearer ${harness.tokens.elder}` },
      });
      assert.equal(listRes.status, 200);
      const { contacts } = await listRes.json();
      assert.equal(contacts.length, 3);
      assert.deepEqual(
        contacts.map((c) => c.priority_order),
        [1, 2, 3]
      );

      // POST when all 3 slots full -> 409 MAX_EMERGENCY_CONTACTS
      const fullRes = await fetch(`${base}/api/elders/${elderId}/emergency-contacts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ name: 'Extra', relation: 'Neighbor', phone: '01009998877' }),
      });
      assert.equal(fullRes.status, 409);

      // DELETE slot 2 (Tarek) -> succeeds, then POST reuses slot 2
      const del2 = await fetch(
        `${base}/api/elders/${elderId}/emergency-contacts/${contacts[1].contact_id}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${harness.tokens.elder}` },
        }
      );
      assert.equal(del2.status, 200);

      const addReuse = await fetch(`${base}/api/elders/${elderId}/emergency-contacts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ name: 'Uncle Ali', relation: 'Uncle', phone: '01005556677' }),
      });
      assert.equal(addReuse.status, 201);
      const addedBody = await addReuse.json();
      assert.equal(addedBody.contact.priority_order, 2);
      assert.equal(addedBody.contact.phone, '+201005556677');

      // PUT /order reorders contacts 1 <-> 3
      const currentContacts = harness.getContacts();
      const reversedIds = [
        currentContacts[2].contact_id,
        currentContacts[1].contact_id,
        currentContacts[0].contact_id,
      ];
      const reorderRes = await fetch(`${base}/api/elders/${elderId}/emergency-contacts/order`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ ordered_contact_ids: reversedIds }),
      });
      assert.equal(reorderRes.status, 200);
      const reorderedBody = await reorderRes.json();
      assert.deepEqual(
        reorderedBody.contacts.map((c) => c.contact_id),
        reversedIds
      );
      assert.deepEqual(
        reorderedBody.contacts.map((c) => c.priority_order),
        [1, 2, 3]
      );

      // Invalid order list (missing contact) -> 400
      const badOrderRes = await fetch(`${base}/api/elders/${elderId}/emergency-contacts/order`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${harness.tokens.elder}`,
        },
        body: JSON.stringify({ ordered_contact_ids: [reversedIds[0]] }),
      });
      assert.equal(badOrderRes.status, 400);

      // Delete down to 1 active contact, then deleting the last one -> 409 LAST_EMERGENCY_CONTACT
      await fetch(`${base}/api/elders/${elderId}/emergency-contacts/${reversedIds[2]}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${harness.tokens.elder}` },
      });
      await fetch(`${base}/api/elders/${elderId}/emergency-contacts/${reversedIds[1]}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${harness.tokens.elder}` },
      });

      const deleteLastRes = await fetch(
        `${base}/api/elders/${elderId}/emergency-contacts/${reversedIds[0]}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${harness.tokens.elder}` },
        }
      );
      assert.equal(deleteLastRes.status, 409);
      const lastBody = await deleteLastRes.json();
      assert.equal(lastBody.error.code, 'LAST_EMERGENCY_CONTACT');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('returns 409 CONTACT_HAS_SOS_HISTORY when Postgres blocks deletion via FK 23503', async () => {
    const harness = createSosTestHarness({ rejectDeleteWithFk: true });
    const [fatima] = harness.getContacts();

    await assert.rejects(
      () =>
        harness.service.deleteContact({
          elderId: harness.ids.elderId,
          contactId: fatima.contact_id,
        }),
      (err) => err.status === 409 && err.code === 'CONTACT_HAS_SOS_HISTORY'
    );
  });
});
