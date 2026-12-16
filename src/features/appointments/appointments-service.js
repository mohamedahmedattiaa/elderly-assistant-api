import { withTransaction } from '../../infra/db.js';
import { EVENTS } from '../../infra/events.js';
import { createNoopSocketGateway } from '../../infra/socket.js';

import { appointmentError } from './appointments-schemas.js';
import * as repository from './appointments-repository.js';

function toVisitPlanPayload(elderId, appointment) {
  return {
    appointment_id: appointment.appointment_id,
    user_id: elderId,
    hospital_id: appointment.hospital_id,
    doctor_name: appointment.doctor_name,
    department: appointment.department,
    specialty: appointment.specialty,
    scheduled_at: appointment.scheduled_at,
    companion_name: appointment.companion_name,
    companion_relation: appointment.companion_relation,
    companion_phone: appointment.companion_phone,
    family_note: appointment.family_note,
    reminder_enabled: appointment.reminder_enabled,
    status: appointment.status,
  };
}

export function createAppointmentsService({
  repo = repository,
  transaction = withTransaction,
  socket = createNoopSocketGateway(),
} = {}) {
  return {
    getAppointmentElder(appointmentId) {
      return repo.findAppointmentOwner(appointmentId);
    },

    async listAppointments(elderId) {
      const rows = await repo.listAppointmentsForElder(elderId);

      const upcoming = [];
      const past = [];
      const now = Date.now();

      for (const appointment of rows) {
        if (
          appointment.status === 'upcoming' &&
          new Date(appointment.scheduled_at).getTime() >= now
        ) {
          upcoming.push(appointment);
        } else {
          past.push(appointment);
        }
      }

      return { upcoming, past };
    },

    createAppointment(data, caregiverId) {
      return transaction(async (client) => {
        if (data.hospital_id) {
          const exists = await repo.hospitalExistsForElder(client, data.hospital_id, data.elder_id);

          if (!exists) {
            throw appointmentError(404, 'HOSPITAL_NOT_FOUND', 'Hospital not found for this elder');
          }
        }

        return repo.insertAppointment(client, [
          data.elder_id,
          caregiverId,
          data.hospital_id || null,
          data.doctor_name.trim(),
          data.department?.trim() || null,
          data.specialty?.trim() || null,
          new Date(data.scheduled_at).toISOString(),
          data.companion_name?.trim() || null,
          data.companion_relation?.trim() || null,
          data.companion_phone?.trim() || null,
          data.family_note?.trim() || null,
          data.reminder_enabled,
        ]);
      });
    },

    updateAppointment(appointmentId, elderId, body) {
      return transaction(async (client) => {
        if (body.hospital_id) {
          const exists = await repo.hospitalExistsForElder(client, body.hospital_id, elderId);

          if (!exists) {
            throw appointmentError(404, 'HOSPITAL_NOT_FOUND', 'Hospital not found');
          }
        }

        const appointment = await repo.updateUpcomingAppointment(
          client,
          appointmentId,
          elderId,
          body
        );

        if (!appointment) {
          throw appointmentError(
            404,
            'APPOINTMENT_NOT_FOUND_OR_NOT_UPCOMING',
            'Appointment not found or not upcoming'
          );
        }

        return appointment;
      });
    },

    cancelAppointment(appointmentId, elderId) {
      return transaction(async (client) => {
        const appointment = await repo.cancelUpcomingAppointment(client, appointmentId, elderId);

        if (!appointment) {
          throw appointmentError(
            404,
            'APPOINTMENT_NOT_FOUND',
            'Appointment not found or cannot be cancelled'
          );
        }

        return appointment;
      });
    },

    // Emits visit_plan_synced to the elder and every approved caregiver after
    // the write has committed. A socket failure never fails the request.
    async publishVisitPlan(elderId, appointment) {
      const payload = toVisitPlanPayload(elderId, appointment);

      try {
        socket.toElder(elderId, EVENTS.VISIT_PLAN_SYNCED, payload);

        const caregiverIds = await repo.findApprovedCaregiverIds(elderId);

        for (const caregiverId of caregiverIds) {
          socket.toCaregiver(caregiverId, EVENTS.VISIT_PLAN_SYNCED, payload);
        }
      } catch (error) {
        console.error('[appointments] Socket notification failed:', error);
      }
    },
  };
}
