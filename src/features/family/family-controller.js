import { z } from 'zod';
import { assertUuid, UUID_REGEX, validate } from '../../utils/validate.js';

const linkRequestSchema = z
  .object({
    pairing_code: z.string().trim().min(1).optional(),
    elder_code_or_phone: z.string().trim().min(1).optional(),
    relation: z.string().trim().min(1).max(40).default('Family'),
  })
  .refine((data) => Boolean(data.pairing_code || data.elder_code_or_phone), {
    message: 'pairing_code or elder_code_or_phone is required',
    path: ['pairing_code'],
  });

const respondSchema = z.object({
  status: z.enum(['approved', 'declined', 'rejected']),
});

const updatePermissionsSchema = z.object({
  elder_id: z.string().regex(UUID_REGEX).optional(),
  caregiver_id: z.string().regex(UUID_REGEX).optional(),
  share_meds: z.boolean().optional(),
  share_missed_meds: z.boolean().optional(),
  share_sos: z.boolean().optional(),
  share_sos_alerts: z.boolean().optional(),
  share_location: z.boolean().optional(),
  caregiver_med_notifs: z.boolean().optional(),
  caregiver_daily_summary: z.boolean().optional(),
});

export function createFamilyController(service) {
  return {
    async createLinkRequest(req, res, next) {
      try {
        const data = validate(linkRequestSchema, req.body);
        const result = await service.createLinkRequest({
          caregiverId: req.user.user_id,
          elderCodeOrPhone: data.elder_code_or_phone || data.pairing_code,
          relation: data.relation,
        });
        return res.status(201).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async respondToLinkRequest(req, res, next) {
      try {
        const requestId = assertUuid(req.params.requestId, 'requestId');
        const data = validate(respondSchema, req.body);
        const result = await service.respondToLinkRequest({
          elderId: req.user.user_id,
          requestId,
          status: data.status,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async listElders(req, res, next) {
      try {
        const result = await service.listElders(req.user.user_id);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async getPermissions(req, res, next) {
      try {
        const querySource = req.normalizedQuery || req.query || {};
        const elderId = querySource.elder_id
          ? assertUuid(querySource.elder_id, 'elder_id')
          : undefined;
        const caregiverId = querySource.caregiver_id
          ? assertUuid(querySource.caregiver_id, 'caregiver_id')
          : undefined;

        const result = await service.getPermissions({
          actor: req.user,
          elderId,
          caregiverId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async updatePermissions(req, res, next) {
      try {
        const data = validate(updatePermissionsSchema, req.body);
        const result = await service.updatePermissions({
          actor: req.user,
          elderId: data.elder_id,
          caregiverId: data.caregiver_id,
          permissions: data,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },
  };
}
