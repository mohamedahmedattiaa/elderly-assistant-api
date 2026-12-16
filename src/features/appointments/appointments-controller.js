import {
  listAppointmentsQuerySchema,
  appointmentIdSchema,
  createAppointmentSchema,
  updateAppointmentSchema,
  appointmentError,
  parseWith,
} from './appointments-schemas.js';

export function createAppointmentsController({ service }) {
  return {
    // An elder who omits elder_id reads their own appointments. Anyone else
    // still has to name the elder, and consent is checked afterwards.
    parseListQuery(req, _res, next) {
      try {
        const source = { ...(req.query ?? {}) };
        if (req.user?.role === 'elder' && !source.elder_id) {
          source.elder_id = req.user.user_id;
        }

        const { elder_id: elderId } = parseWith(listAppointmentsQuerySchema, source);
        req.params.elderId = elderId;
        return next();
      } catch (error) {
        return next(error);
      }
    },

    // Validation runs before consent (as it always has) so malformed payloads
    // keep their 400 codes; the parsed body replaces req.body so consent and
    // idempotency see the validated elder_id.
    validateCreate(req, _res, next) {
      try {
        req.body = parseWith(createAppointmentSchema, req.body);
        return next();
      } catch (error) {
        return next(error);
      }
    },

    async loadAppointmentElder(req, _res, next) {
      try {
        parseWith(appointmentIdSchema, req.params.id, 'INVALID_ID');

        const owner = await service.getAppointmentElder(req.params.id);

        if (!owner) {
          return next(appointmentError(404, 'APPOINTMENT_NOT_FOUND', 'Appointment not found'));
        }

        req.params.elderId = owner.user_id;
        return next();
      } catch (error) {
        return next(error);
      }
    },

    async list(req, res, next) {
      try {
        const result = await service.listAppointments(req.params.elderId);
        return res.json(result);
      } catch (error) {
        return next(error);
      }
    },

    async create(req, res, next) {
      try {
        const appointment = await service.createAppointment(req.body, req.user.user_id);

        await service.publishVisitPlan(req.body.elder_id, appointment);

        return res.status(201).json({ appointment });
      } catch (error) {
        return next(error);
      }
    },

    async update(req, res, next) {
      try {
        const { id, elderId } = req.params;
        const body = parseWith(updateAppointmentSchema, req.body);

        const appointment = await service.updateAppointment(id, elderId, body);

        await service.publishVisitPlan(elderId, appointment);

        return res.json({ appointment });
      } catch (error) {
        return next(error);
      }
    },

    async cancel(req, res, next) {
      try {
        const { id, elderId } = req.params;
        const appointment = await service.cancelAppointment(id, elderId);

        await service.publishVisitPlan(elderId, appointment);

        return res.json({ appointment });
      } catch (error) {
        return next(error);
      }
    },
  };
}
