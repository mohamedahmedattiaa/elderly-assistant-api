import { EVENTS } from '../../infra/events.js';
import { AppError } from '../../middleware/error-handler.js';
import { normalizePhoneToE164, toWesternDigits } from '../../middleware/normalize-phone.js';

function formatPermissions(row) {
  return {
    elder_id: row.elder_id,
    caregiver_id: row.caregiver_id,
    share_meds: row.share_meds,
    share_missed_meds: row.share_meds,
    share_sos: row.share_sos,
    share_sos_alerts: row.share_sos,
    share_location: row.share_location,
    caregiver_med_notifs: row.caregiver_med_notifs,
    caregiver_daily_summary: row.caregiver_daily_summary,
  };
}

export function createFamilyService({ repo, socket, withTransaction }) {
  return {
    async createLinkRequest({ caregiverId, elderCodeOrPhone, relation = 'Family' }) {
      const normalizedInput = toWesternDigits(elderCodeOrPhone).trim();
      let elder;

      if (/^\d{6}$/.test(normalizedInput)) {
        elder = await repo.findElderByPairingCode(normalizedInput);
      } else {
        const e164 = normalizePhoneToE164(normalizedInput);
        elder = await repo.findElderByPhone(e164);
      }

      if (!elder) {
        throw new AppError(
          404,
          'ELDER_NOT_FOUND',
          'لم يتم العثور على حساب المسن بهذا الرمز أو الرقم',
          'No elder account matches that pairing code or phone number'
        );
      }

      const existing = await repo.findExistingLink(elder.user_id, caregiverId);
      if (existing?.consent_status === 'approved') {
        throw new AppError(
          409,
          'ALREADY_LINKED',
          'هذا الحساب مرتبط بالفعل بالمسن',
          'Caregiver is already linked to this elder'
        );
      }
      if (existing?.consent_status === 'pending') {
        throw new AppError(
          409,
          'LINK_REQUEST_PENDING',
          'يوجد طلب ربط قيد الانتظار بالفعل',
          'A link request is already pending for this elder'
        );
      }

      const link = await repo.createPendingLink({
        elderId: elder.user_id,
        caregiverId,
        relation,
      });

      socket.toElder(elder.user_id, EVENTS.LINK_REQUEST_CREATED, {
        request_id: link.link_id,
        elder_id: elder.user_id,
        caregiver_id: caregiverId,
        status: link.consent_status,
      });

      return {
        request_id: link.link_id,
        elder_id: link.user_id,
        status: link.consent_status,
        requested_at: link.requested_at,
      };
    },

    async respondToLinkRequest({ elderId, requestId, status }) {
      const normalizedStatus = status === 'rejected' ? 'declined' : status;

      const committed = await withTransaction(async (client) => {
        const pending = await repo.lockPendingLink(client, requestId, elderId);
        if (!pending) {
          throw new AppError(
            404,
            'LINK_REQUEST_NOT_FOUND',
            'طلب الربط غير موجود أو تمت معالجته مسبقاً',
            'Pending link request was not found'
          );
        }

        const updatedLink = await repo.updateLinkStatus(client, pending.link_id, normalizedStatus);
        let emergencyContact = null;

        if (normalizedStatus === 'approved') {
          const caregiver = await repo.findCaregiverById(pending.caregiver_id, client);
          if (!caregiver) {
            throw new AppError(
              404,
              'CAREGIVER_NOT_FOUND',
              'حساب المرافق غير موجود',
              'Caregiver account was not found'
            );
          }

          emergencyContact = await repo.ensureEmergencyContact(client, {
            elderId: pending.user_id,
            caregiverId: pending.caregiver_id,
            name: caregiver.name,
            relation: pending.relation_to_elder,
            phone: caregiver.phone,
          });
        }

        return {
          link: updatedLink,
          caregiverId: pending.caregiver_id,
          emergencyContact,
        };
      });

      socket.toCaregiver(committed.caregiverId, EVENTS.LINK_REQUEST_UPDATED, {
        request_id: committed.link.link_id,
        status: normalizedStatus,
      });

      return {
        request_id: committed.link.link_id,
        elder_id: committed.link.user_id,
        caregiver_id: committed.caregiverId,
        status: normalizedStatus,
        emergency_contact_added: Boolean(committed.emergencyContact),
      };
    },

    async listElders(caregiverId) {
      const elders = await repo.listLinkedElders(caregiverId);
      return { elders };
    },

    async getPermissions({ actor, elderId, caregiverId }) {
      const targetElderId = actor.role === 'elder' ? actor.user_id : elderId;
      const targetCaregiverId = actor.role === 'family' ? actor.user_id : caregiverId;

      if (!targetElderId) {
        throw new AppError(400, 'INVALID_REQUEST', 'معرف المسن مطلوب', 'elder_id is required');
      }

      const row = await repo.getPermissions({
        elderId: targetElderId,
        caregiverId: targetCaregiverId,
      });

      if (!row) {
        throw new AppError(
          404,
          'LINK_NOT_FOUND',
          'لم يتم العثور على رابط عائلي مفعل',
          'No approved family link found'
        );
      }

      return formatPermissions(row);
    },

    async updatePermissions({ actor, elderId, caregiverId, permissions }) {
      const targetElderId = actor.role === 'elder' ? actor.user_id : elderId;
      const targetCaregiverId = actor.role === 'family' ? actor.user_id : caregiverId;

      if (!targetElderId) {
        throw new AppError(400, 'INVALID_REQUEST', 'معرف المسن مطلوب', 'elder_id is required');
      }

      if (!targetCaregiverId) {
        throw new AppError(
          400,
          'INVALID_REQUEST',
          'معرف المرافق مطلوب لتحديث الصلاحيات',
          'caregiver_id is required when updating permissions'
        );
      }

      const row = await repo.updatePermissions({
        elderId: targetElderId,
        caregiverId: targetCaregiverId,
        share_meds: permissions.share_meds ?? permissions.share_missed_meds,
        share_sos: permissions.share_sos ?? permissions.share_sos_alerts,
        share_location: permissions.share_location,
        caregiver_med_notifs: permissions.caregiver_med_notifs,
        caregiver_daily_summary: permissions.caregiver_daily_summary,
      });

      if (!row) {
        throw new AppError(
          404,
          'LINK_NOT_FOUND',
          'لم يتم العثور على رابط عائلي مفعل',
          'No approved family link found'
        );
      }

      return formatPermissions(row);
    },
  };
}
