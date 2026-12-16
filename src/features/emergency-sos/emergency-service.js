import { EVENTS } from '../../infra/events.js';
import { DEFAULT_ESCALATION_DELAY_MS } from '../../infra/jobs/sos-queue.js';
import { createNoopSosStateStore } from '../../infra/sos-state-store.js';
import { AppError } from '../../middleware/error-handler.js';

function formatEventWithState(event, actions, cached) {
  const lastAction = actions[actions.length - 1] || null;
  const isActive = event.status === 'active';
  const isExhausted = Boolean(
    cached?.all_contacts_exhausted ??
    (isActive && (actions.length === 0 || lastAction?.status === 'no_answer'))
  );

  let activePriorityOrder = null;
  if (isActive && !isExhausted) {
    if (cached && Object.hasOwn(cached, 'active_priority_order')) {
      activePriorityOrder = cached.active_priority_order;
    } else if (lastAction?.status === 'sent') {
      activePriorityOrder = lastAction.priority_step;
    }
  }

  return {
    ...event,
    active_priority_order: activePriorityOrder,
    all_contacts_exhausted: isExhausted,
    responder_lat: cached?.responder_lat ?? null,
    responder_lng: cached?.responder_lng ?? null,
    actions,
  };
}

function buildAlertLabel(source) {
  if (source === 'voice') return 'استغاثة صوتية عبر المساعد';
  if (source === 'text') return 'استغاثة نصية عبر المساعد';
  return 'زر المساعدة في التطبيق';
}

function buildAlertPayload(event, contact) {
  return {
    alert_id: event.event_id,
    event_id: event.event_id,
    elder_id: event.user_id,
    alert_type: buildAlertLabel(event.trigger_source),
    severity: 'critical',
    priority_order: contact.priority_order,
    contact_id: contact.contact_id,
    contact_name: contact.name,
    latitude: event.latitude,
    longitude: event.longitude,
    address: event.address,
    timestamp:
      event.triggered_at instanceof Date
        ? event.triggered_at.toISOString()
        : String(event.triggered_at || new Date().toISOString()),
  };
}

export function createEmergencyService({
  repo,
  socket,
  sosQueue,
  sosStateStore = createNoopSosStateStore(),
  withTransaction,
  escalationDelayMs = DEFAULT_ESCALATION_DELAY_MS,
}) {
  function broadcastToElderAndCaregivers(elderId, caregiverIds, eventName, payload) {
    socket.toElder(elderId, eventName, payload);
    const unique = new Set(caregiverIds.filter(Boolean));
    for (const cgId of unique) {
      socket.toCaregiver(cgId, eventName, payload);
    }
  }

  return {
    async triggerSos({
      elderId,
      lat = null,
      lng = null,
      address = null,
      source = 'button',
      triggeredAt = null,
    }) {
      const txResult = await withTransaction(async (client) => {
        const elder = await repo.lockElderRow(client, elderId);
        if (!elder) {
          throw new AppError(404, 'ELDER_NOT_FOUND', 'حساب المسن غير موجود', 'Elder not found');
        }

        const existing = await repo.findActiveEventForElder(elderId, client);
        if (existing) {
          const actions = await repo.listActionsForEvent(existing.event_id, client);
          return {
            alreadyActive: true,
            event: existing,
            actions,
          };
        }

        const event = await repo.createEmergencyEvent(client, {
          userId: elderId,
          triggerSource: source,
          latitude: lat,
          longitude: lng,
          address: address || elder.home_address || null,
          triggeredAt,
        });

        if (lat !== null && lng !== null) {
          await repo.logSosLocation(client, { userId: elderId, latitude: lat, longitude: lng });
        }

        const contacts = await repo.listActiveEmergencyContacts(elderId, client);
        const firstContact = contacts[0] || null;
        const nextContact = contacts[1] || null;
        const approvedCaregiverIds = await repo.findApprovedCaregiverIdsForSos(elderId, client);
        const approvedSet = new Set(approvedCaregiverIds);

        if (firstContact) {
          await repo.insertEmergencyAction(client, {
            eventId: event.event_id,
            contactId: firstContact.contact_id,
            priorityStep: firstContact.priority_order,
            actionType: 'socket',
            status: 'sent',
          });
          await repo.insertSosNotification(client, {
            userId: elderId,
            caregiverId:
              firstContact.caregiver_id && approvedSet.has(firstContact.caregiver_id)
                ? firstContact.caregiver_id
                : null,
            content: `تنبيه طوارئ عاجل من ${elder.name}`,
            referenceId: event.event_id,
          });
        }

        return {
          alreadyActive: false,
          event,
          firstContact,
          nextContact,
          approvedCaregiverIds,
        };
      });

      if (txResult.alreadyActive) {
        const cached = await sosStateStore.get(txResult.event.event_id);
        const formatted = formatEventWithState(txResult.event, txResult.actions, cached);
        return {
          already_active: true,
          event_id: formatted.event_id,
          status: formatted.status,
          active_priority_order: formatted.active_priority_order,
          all_contacts_exhausted: formatted.all_contacts_exhausted,
          responded_by_name: formatted.responded_by_name ?? null,
          triggered_at: formatted.triggered_at,
        };
      }

      const { event, firstContact, nextContact, approvedCaregiverIds } = txResult;
      const approvedSet = new Set(approvedCaregiverIds);

      if (!firstContact) {
        await sosStateStore.save(event.event_id, {
          event_id: event.event_id,
          user_id: elderId,
          status: 'active',
          active_priority_order: null,
          all_contacts_exhausted: true,
          updated_at: new Date().toISOString(),
        });
        broadcastToElderAndCaregivers(
          elderId,
          approvedCaregiverIds,
          EVENTS.ALL_CONTACTS_EXHAUSTED,
          {
            event_id: event.event_id,
            elder_id: elderId,
            exhausted_at: new Date().toISOString(),
          }
        );

        return {
          already_active: false,
          event_id: event.event_id,
          status: event.status,
          active_priority_order: null,
          all_contacts_exhausted: true,
          triggered_at: event.triggered_at,
        };
      }

      await sosStateStore.save(event.event_id, {
        event_id: event.event_id,
        user_id: elderId,
        status: 'active',
        active_priority_order: firstContact.priority_order,
        all_contacts_exhausted: false,
        escalation_delay_ms: escalationDelayMs,
        updated_at: new Date().toISOString(),
      });

      const alertPayload = buildAlertPayload(event, firstContact);
      socket.toElder(elderId, EVENTS.ALERT_TRIGGERED, alertPayload);
      if (firstContact.caregiver_id && approvedSet.has(firstContact.caregiver_id)) {
        socket.toCaregiver(firstContact.caregiver_id, EVENTS.ALERT_TRIGGERED, alertPayload);
      }

      try {
        await sosQueue.scheduleEscalation({
          eventId: event.event_id,
          userId: elderId,
          fromPriority: firstContact.priority_order,
          toPriority: nextContact ? nextContact.priority_order : null,
          exhausted: !nextContact,
          delayMs: escalationDelayMs,
        });
      } catch (err) {
        console.error('[emergency-sos] failed to schedule initial escalation:', err);
      }

      return {
        already_active: false,
        event_id: event.event_id,
        status: event.status,
        active_priority_order: firstContact.priority_order,
        triggered_at: event.triggered_at,
      };
    },

    async processEscalationStep({ eventId, fromPriority }) {
      const txResult = await withTransaction(async (client) => {
        const event = await repo.lockEventById(client, eventId);
        if (!event || event.status !== 'active') {
          return { skipped: true, reason: event?.status || 'not_found' };
        }

        const existingActions = await repo.listActionsForEvent(eventId, client);
        const minPriority = fromPriority ?? 0;

        if (existingActions.some((a) => a.priority_step > minPriority)) {
          return { skipped: true, reason: 'already_escalated' };
        }

        if (
          fromPriority != null &&
          existingActions.some((a) => a.priority_step === fromPriority) &&
          !existingActions.some((a) => a.priority_step === fromPriority && a.status === 'sent')
        ) {
          return { skipped: true, reason: 'step_already_processed' };
        }

        if (fromPriority != null) {
          await repo.markStepActionsNoAnswer(client, { eventId, priorityStep: fromPriority });
        }

        const contacts = await repo.listActiveEmergencyContacts(event.user_id, client);
        const approvedCaregiverIds = await repo.findApprovedCaregiverIdsForSos(
          event.user_id,
          client
        );
        const approvedSet = new Set(approvedCaregiverIds);

        const nextContact = contacts.find((c) => c.priority_order > minPriority) || null;

        if (!nextContact) {
          return {
            skipped: false,
            exhausted: true,
            event,
            approvedCaregiverIds,
          };
        }

        const followingContact =
          contacts.find((c) => c.priority_order > nextContact.priority_order) || null;

        await repo.insertEmergencyAction(client, {
          eventId,
          contactId: nextContact.contact_id,
          priorityStep: nextContact.priority_order,
          actionType: 'socket',
          status: 'sent',
        });

        await repo.insertSosNotification(client, {
          userId: event.user_id,
          caregiverId:
            nextContact.caregiver_id && approvedSet.has(nextContact.caregiver_id)
              ? nextContact.caregiver_id
              : null,
          content: `تم تصعيد تنبيه الطوارئ إلى الأولوية ${nextContact.priority_order}`,
          referenceId: eventId,
        });

        return {
          skipped: false,
          exhausted: false,
          event,
          nextContact,
          followingContact,
          approvedCaregiverIds,
        };
      });

      if (txResult.skipped) {
        return txResult;
      }

      const { event, approvedCaregiverIds } = txResult;
      const approvedSet = new Set(approvedCaregiverIds);

      if (txResult.exhausted) {
        const exhaustedAt = new Date().toISOString();
        await sosStateStore.save(eventId, {
          event_id: eventId,
          user_id: event.user_id,
          status: 'active',
          active_priority_order: null,
          all_contacts_exhausted: true,
          exhausted_at: exhaustedAt,
          updated_at: exhaustedAt,
        });

        broadcastToElderAndCaregivers(
          event.user_id,
          approvedCaregiverIds,
          EVENTS.ALL_CONTACTS_EXHAUSTED,
          { event_id: eventId, elder_id: event.user_id, exhausted_at: exhaustedAt }
        );

        return { skipped: false, exhausted: true, event_id: eventId };
      }

      const { nextContact, followingContact } = txResult;
      const escalatedAt = new Date().toISOString();

      await sosStateStore.save(eventId, {
        event_id: eventId,
        user_id: event.user_id,
        status: 'active',
        active_priority_order: nextContact.priority_order,
        all_contacts_exhausted: false,
        escalation_delay_ms: escalationDelayMs,
        updated_at: escalatedAt,
      });

      const alertPayload = buildAlertPayload(event, nextContact);
      if (nextContact.caregiver_id && approvedSet.has(nextContact.caregiver_id)) {
        socket.toCaregiver(nextContact.caregiver_id, EVENTS.ALERT_TRIGGERED, alertPayload);
      }

      broadcastToElderAndCaregivers(
        event.user_id,
        approvedCaregiverIds,
        EVENTS.EMERGENCY_ESCALATED,
        {
          event_id: eventId,
          elder_id: event.user_id,
          from_priority: fromPriority,
          to_priority: nextContact.priority_order,
          contact_id: nextContact.contact_id,
          contact_name: nextContact.name,
          escalated_at: escalatedAt,
        }
      );

      try {
        await sosQueue.scheduleEscalation({
          eventId,
          userId: event.user_id,
          fromPriority: nextContact.priority_order,
          toPriority: followingContact ? followingContact.priority_order : null,
          exhausted: !followingContact,
          delayMs: escalationDelayMs,
        });
      } catch (err) {
        console.error('[emergency-sos] failed to schedule next escalation:', err);
      }

      return {
        skipped: false,
        exhausted: false,
        event_id: eventId,
        to_priority: nextContact.priority_order,
      };
    },

    async updateStatus({
      eventId,
      actor,
      status,
      responderName = null,
      responderLat = null,
      responderLng = null,
      resolvedAt = null,
    }) {
      const txResult = await withTransaction(async (client) => {
        const event = await repo.lockEventById(client, eventId);
        if (!event) {
          throw new AppError(
            404,
            'EMERGENCY_NOT_FOUND',
            'حالة الطوارئ غير موجودة',
            'Emergency event not found'
          );
        }

        if (actor.role === 'elder') {
          if (event.user_id !== actor.user_id) {
            throw new AppError(403, 'FORBIDDEN', 'ليس لديك صلاحية على هذا الطلب', 'Forbidden');
          }
          if (status === 'acknowledged') {
            throw new AppError(
              403,
              'FORBIDDEN',
              'يمكن لأحد أفراد العائلة فقط تأكيد الاستجابة',
              'Only an approved caregiver can acknowledge an emergency'
            );
          }
        } else if (actor.role === 'family') {
          const allowed = await repo.hasApprovedSosConsent(event.user_id, actor.user_id, client);
          if (!allowed) {
            throw new AppError(
              403,
              'FORBIDDEN',
              'ليس لديك صلاحية متابعة طوارئ هذا المسن',
              'Approved caregiver SOS consent is required'
            );
          }
          if (status === 'cancelled_by_elder') {
            throw new AppError(
              403,
              'FORBIDDEN',
              'يمكن للمسن فقط إلغاء طلب الاستغاثة',
              'Only the elder can cancel an emergency with cancelled_by_elder'
            );
          }
        } else {
          throw new AppError(403, 'FORBIDDEN', 'غير مصرح لدورك بهذا الإجراء', 'Forbidden');
        }

        const validTransition =
          (status === 'cancelled_by_elder' && event.status === 'active') ||
          (status === 'acknowledged' && event.status === 'active') ||
          (status === 'resolved' && (event.status === 'active' || event.status === 'acknowledged'));

        if (!validTransition) {
          throw new AppError(
            409,
            'INVALID_EMERGENCY_TRANSITION',
            'تم تحديث أو إنهاء حالة الطوارئ مسبقاً',
            `Cannot transition emergency from "${event.status}" to "${status}"`
          );
        }

        let resolvedResponderName = responderName;
        if (!resolvedResponderName && actor.role === 'family') {
          resolvedResponderName = await repo.findCaregiverNameById(actor.user_id, client);
        }

        const updated = await repo.updateEmergencyEventStatus(client, {
          eventId,
          status,
          acknowledgedByCaregiverId:
            status === 'acknowledged' && actor.role === 'family' ? actor.user_id : null,
          respondedByName: resolvedResponderName,
          resolvedAt,
        });

        if (status === 'acknowledged' && actor.role === 'family') {
          await repo.markLatestActionAck(client, { eventId, caregiverId: actor.user_id });
        }

        const approvedCaregiverIds = await repo.findApprovedCaregiverIdsForSos(
          event.user_id,
          client
        );

        return { updated, approvedCaregiverIds };
      });

      const { updated, approvedCaregiverIds } = txResult;

      // Immediately halt all pending BullMQ escalation jobs without failing the committed DB transition
      let escalationHalted = true;
      try {
        await sosQueue.cancelEscalations(eventId);
      } catch (err) {
        escalationHalted = false;
        console.error('[emergency-sos] failed to cancel BullMQ escalations:', err);
      }

      if (status === 'acknowledged') {
        await sosStateStore.save(eventId, {
          event_id: eventId,
          user_id: updated.user_id,
          status: 'acknowledged',
          responded_by_name: updated.responded_by_name,
          responder_lat: responderLat,
          responder_lng: responderLng,
          acknowledged_at: updated.acknowledged_at,
          updated_at: new Date().toISOString(),
        });

        broadcastToElderAndCaregivers(
          updated.user_id,
          approvedCaregiverIds,
          EVENTS.EMERGENCY_ACKNOWLEDGED,
          {
            event_id: eventId,
            elder_id: updated.user_id,
            responder_name: updated.responded_by_name,
            responder_lat: responderLat,
            responder_lng: responderLng,
            acknowledged_at: updated.acknowledged_at,
          }
        );
      } else if (status === 'cancelled_by_elder') {
        await sosStateStore.clear(eventId);
        broadcastToElderAndCaregivers(
          updated.user_id,
          approvedCaregiverIds,
          EVENTS.EMERGENCY_CANCELLED,
          {
            event_id: eventId,
            elder_id: updated.user_id,
            cancelled_at: updated.resolved_at,
          }
        );
      } else if (status === 'resolved') {
        await sosStateStore.clear(eventId);
        broadcastToElderAndCaregivers(
          updated.user_id,
          approvedCaregiverIds,
          EVENTS.EMERGENCY_RESOLVED,
          {
            event_id: eventId,
            elder_id: updated.user_id,
            responder_name: updated.responded_by_name,
            resolved_at: updated.resolved_at,
          }
        );
      }

      return { ...updated, escalation_halted: escalationHalted };
    },

    async getActive({ actor, elderId = null }) {
      let event = null;
      if (actor.role === 'elder') {
        event = await repo.findActiveEventForElder(actor.user_id);
      } else if (actor.role === 'family') {
        if (elderId) {
          const allowed = await repo.hasApprovedSosConsent(elderId, actor.user_id);
          if (!allowed) {
            throw new AppError(
              403,
              'FORBIDDEN',
              'ليس لديك صلاحية متابعة طوارئ هذا المسن',
              'Approved caregiver SOS consent is required'
            );
          }
        }
        event = await repo.findActiveEventForCaregiver(actor.user_id, elderId);
      }

      if (!event) {
        return { active: false, event: null };
      }

      const [actions, cached] = await Promise.all([
        repo.listActionsForEvent(event.event_id),
        sosStateStore.get(event.event_id),
      ]);

      return {
        active: true,
        event: formatEventWithState(event, actions, cached),
      };
    },

    async getById({ eventId, actor }) {
      const event = await repo.findEventById(eventId);
      if (!event) {
        throw new AppError(
          404,
          'EMERGENCY_NOT_FOUND',
          'حالة الطوارئ غير موجودة',
          'Emergency event not found'
        );
      }

      if (actor.role === 'elder' && event.user_id !== actor.user_id) {
        throw new AppError(403, 'FORBIDDEN', 'ليس لديك صلاحية عرض هذا الطلب', 'Forbidden');
      }

      if (actor.role === 'family') {
        const allowed = await repo.hasApprovedSosConsent(event.user_id, actor.user_id);
        if (!allowed) {
          throw new AppError(
            403,
            'FORBIDDEN',
            'ليس لديك صلاحية عرض طوارئ هذا المسن',
            'Approved caregiver SOS consent is required'
          );
        }
      }

      const [actions, cached] = await Promise.all([
        repo.listActionsForEvent(event.event_id),
        sosStateStore.get(event.event_id),
      ]);

      return {
        event: formatEventWithState(event, actions, cached),
      };
    },

    async recoverOverdueEscalations() {
      const activeRows = await repo.listActiveEventsForRecovery();
      let recovered = 0;

      for (const row of activeRows) {
        const cached = await sosStateStore.get(row.event_id);
        if (cached?.all_contacts_exhausted) {
          continue;
        }

        const contacts = await repo.listActiveEmergencyContacts(row.user_id);
        const lastStep = Number(row.last_step || 0);
        const nextContact = contacts.find((c) => c.priority_order > lastStep) || null;

        if (!nextContact && (lastStep === 0 || row.last_action_status === 'no_answer')) {
          continue;
        }

        const baseTs = new Date(row.last_attempted_at || row.triggered_at).getTime();
        const elapsed = Date.now() - baseTs;
        const delayMs = Math.max(0, escalationDelayMs - elapsed);

        await sosQueue.scheduleEscalation({
          eventId: row.event_id,
          userId: row.user_id,
          fromPriority: lastStep || null,
          toPriority: nextContact ? nextContact.priority_order : null,
          exhausted: !nextContact,
          delayMs,
        });
        recovered += 1;
      }

      return recovered;
    },

    async listContacts({ elderId }) {
      const contacts = await repo.listEmergencyContacts(elderId);
      return { contacts };
    },

    async addContact({
      elderId,
      name,
      relation,
      phone,
      caregiverId = null,
      isEmergencyContact = true,
    }) {
      try {
        const contact = await withTransaction(async (client) => {
          const elder = await repo.lockElderRow(client, elderId);
          if (!elder) {
            throw new AppError(404, 'ELDER_NOT_FOUND', 'حساب المسن غير موجود', 'Elder not found');
          }

          const existing = await repo.lockEmergencyContacts(client, elderId);
          const duplicate = existing.find(
            (c) => (caregiverId && c.caregiver_id === caregiverId) || (phone && c.phone === phone)
          );
          if (duplicate) {
            throw new AppError(
              409,
              'DUPLICATE_EMERGENCY_CONTACT',
              'جهة اتصال الطوارئ مضافة مسبقاً',
              'This caregiver or phone number is already in the emergency contacts list'
            );
          }

          const used = new Set(existing.map((c) => Number(c.priority_order)));
          const nextPriority = [1, 2, 3].find((slot) => !used.has(slot));

          if (!nextPriority) {
            throw new AppError(
              409,
              'MAX_EMERGENCY_CONTACTS',
              'تم الوصول للحد الأقصى لجهات اتصال الطوارئ (3 جهات)',
              'Maximum of 3 emergency contacts reached'
            );
          }

          return repo.createEmergencyContact(client, {
            elderId,
            caregiverId,
            priorityOrder: nextPriority,
            name,
            relation,
            phone,
            isEmergencyContact,
          });
        });

        return { contact };
      } catch (err) {
        if (err?.code === '23503') {
          throw new AppError(
            404,
            'CAREGIVER_NOT_FOUND',
            'حساب فرد العائلة غير موجود',
            'Referenced caregiver not found'
          );
        }
        throw err;
      }
    },

    async deleteContact({ elderId, contactId }) {
      try {
        const deleted = await withTransaction(async (client) => {
          const elder = await repo.lockElderRow(client, elderId);
          if (!elder) {
            throw new AppError(404, 'ELDER_NOT_FOUND', 'حساب المسن غير موجود', 'Elder not found');
          }

          const existing = await repo.lockEmergencyContacts(client, elderId);
          const target = existing.find((c) => c.contact_id === contactId);
          if (!target) {
            throw new AppError(
              404,
              'CONTACT_NOT_FOUND',
              'جهة اتصال الطوارئ غير موجودة',
              'Emergency contact not found'
            );
          }

          const remainingActive = existing.filter(
            (c) => c.contact_id !== contactId && c.is_emergency_contact
          );
          if (remainingActive.length === 0) {
            throw new AppError(
              409,
              'LAST_EMERGENCY_CONTACT',
              'لا يمكن حذف آخر جهة اتصال طوارئ مفعلة',
              'Cannot delete the last active emergency contact'
            );
          }

          return repo.deleteEmergencyContact(client, { elderId, contactId });
        });

        return { deleted: true, contact_id: deleted.contact_id };
      } catch (err) {
        if (err?.code === '23503') {
          throw new AppError(
            409,
            'CONTACT_HAS_SOS_HISTORY',
            'لا يمكن حذف جهة اتصال مرتبطة بسجل طوارئ سابق',
            'Cannot delete an emergency contact referenced by past SOS history'
          );
        }
        throw err;
      }
    },

    async reorderContacts({ elderId, orderedContactIds }) {
      const contacts = await withTransaction(async (client) => {
        const elder = await repo.lockElderRow(client, elderId);
        if (!elder) {
          throw new AppError(404, 'ELDER_NOT_FOUND', 'حساب المسن غير موجود', 'Elder not found');
        }

        const existing = await repo.lockEmergencyContacts(client, elderId);
        const existingIds = new Set(existing.map((c) => c.contact_id));
        const requestedIds = new Set(orderedContactIds);

        if (
          orderedContactIds.length !== requestedIds.size ||
          requestedIds.size !== existingIds.size ||
          orderedContactIds.some((id) => !existingIds.has(id))
        ) {
          throw new AppError(
            400,
            'INVALID_CONTACT_ORDER',
            'قائمة جهات الاتصال يجب أن تحتوي على جميع جهات الطوارئ دون تكرار',
            'ordered_contact_ids must contain every emergency contact exactly once'
          );
        }

        return repo.reorderEmergencyContacts(client, { elderId, orderedContactIds });
      });

      return { contacts };
    },
  };
}
