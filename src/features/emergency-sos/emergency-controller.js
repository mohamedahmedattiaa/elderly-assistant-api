import { z } from 'zod';
import { AppError } from '../../middleware/error-handler.js';
import { assertUuid, UUID_REGEX, validate } from '../../utils/validate.js';

const triggerSosSchema = z.object({
  user_id: z.string().regex(UUID_REGEX).optional(),
  lat: z.number().min(-90).max(90).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  address: z.string().trim().max(255).optional(),
  source: z.enum(['button', 'voice', 'text']).optional(),
  trigger_source: z.enum(['button', 'voice', 'text']).optional(),
  triggered_at: z.string().datetime({ offset: true }).optional(),
  ai_event: z.unknown().optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['cancelled_by_elder', 'acknowledged', 'resolved']),
  responder_name: z.string().trim().min(1).max(100).optional(),
  responder_lat: z.number().min(-90).max(90).optional(),
  responder_lng: z.number().min(-180).max(180).optional(),
  resolved_at: z.string().datetime({ offset: true }).optional(),
});

const addContactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  relation: z.string().trim().min(1).max(40),
  phone: z.string().trim().min(1).max(20),
  caregiver_id: z.string().regex(UUID_REGEX).nullable().optional(),
  is_emergency_contact: z.boolean().default(true),
});

const reorderContactsSchema = z.object({
  ordered_contact_ids: z.array(z.string().regex(UUID_REGEX)).min(1).max(3),
});

export function createEmergencyController(service) {
  return {
    async trigger(req, res, next) {
      try {
        const data = validate(triggerSosSchema, req.body || {});
        if (data.user_id && data.user_id !== req.user.user_id) {
          throw new AppError(
            403,
            'FORBIDDEN',
            'يمكنك إرسال طلب الاستغاثة لحسابك فقط',
            'Elders can only trigger SOS for their own account'
          );
        }

        const result = await service.triggerSos({
          elderId: req.user.user_id,
          lat: data.lat ?? data.latitude ?? null,
          lng: data.lng ?? data.longitude ?? null,
          address: data.address ?? null,
          source: data.source || data.trigger_source || 'button',
          triggeredAt: data.triggered_at ?? null,
        });

        return res.status(result.already_active ? 200 : 201).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async updateStatus(req, res, next) {
      try {
        const eventId = assertUuid(req.params.eventId, 'eventId');
        const data = validate(updateStatusSchema, req.body || {});
        const result = await service.updateStatus({
          eventId,
          actor: req.user,
          status: data.status,
          responderName: data.responder_name ?? null,
          responderLat: data.responder_lat ?? null,
          responderLng: data.responder_lng ?? null,
          resolvedAt: data.resolved_at ?? null,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async getActive(req, res, next) {
      try {
        const querySource = req.normalizedQuery || req.query || {};
        const elderId = querySource.elder_id ? assertUuid(querySource.elder_id, 'elder_id') : null;
        const result = await service.getActive({ actor: req.user, elderId });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async getById(req, res, next) {
      try {
        const eventId = assertUuid(req.params.eventId, 'eventId');
        const result = await service.getById({ eventId, actor: req.user });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async listContacts(req, res, next) {
      try {
        const elderId = assertUuid(req.params.elderId, 'elderId');
        const result = await service.listContacts({ elderId });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async addContact(req, res, next) {
      try {
        const elderId = assertUuid(req.params.elderId, 'elderId');
        const data = validate(addContactSchema, req.body || {});
        const result = await service.addContact({
          elderId,
          name: data.name,
          relation: data.relation,
          phone: data.phone,
          caregiverId: data.caregiver_id ?? null,
          isEmergencyContact: data.is_emergency_contact,
        });
        return res.status(201).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async deleteContact(req, res, next) {
      try {
        const elderId = assertUuid(req.params.elderId, 'elderId');
        const contactId = assertUuid(req.params.contactId, 'contactId');
        const result = await service.deleteContact({ elderId, contactId });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async reorderContacts(req, res, next) {
      try {
        const elderId = assertUuid(req.params.elderId, 'elderId');
        const data = validate(reorderContactsSchema, req.body || {});
        const result = await service.reorderContacts({
          elderId,
          orderedContactIds: data.ordered_contact_ids,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },
  };
}
