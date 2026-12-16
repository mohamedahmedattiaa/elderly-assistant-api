import { withTransaction } from '../../infra/db.js';
import { EVENTS } from '../../infra/events.js';
import { createNoopSocketGateway } from '../../infra/socket.js';
import { AppError } from '../../middleware/error-handler.js';

import * as repository from './hospitals-repository.js';
import { HOSPITAL_NAME_CONSTRAINT, hospitalAlreadyExists } from './hospitals-schemas.js';

const notFound = () =>
  new AppError(404, 'HOSPITAL_NOT_FOUND', 'المستشفى غير موجود', 'Hospital not found');

// A duplicate (user_id, name) is a 409; everything else is rethrown untouched.
function mapHospitalError(error) {
  if (error.code === '23505' && error.constraint === HOSPITAL_NAME_CONSTRAINT) {
    return hospitalAlreadyExists();
  }
  return error;
}

export function createHospitalsService({
  repo = repository,
  transaction = withTransaction,
  socket = createNoopSocketGateway(),
} = {}) {
  return {
    getHospitalOwner(hospitalId) {
      return repo.findHospitalOwner(hospitalId);
    },

    listSaved(elderId, filters) {
      return repo.listSavedHospitals(elderId, filters);
    },

    async createHospital(elderId, caregiverId, data) {
      const {
        name,
        address,
        phone,
        latitude,
        longitude,
        is_24h_emergency = false,
        notes = null,
        specialties = [],
      } = data;

      try {
        return await transaction(async (client) => {
          const savedHospital = await repo.insertHospital(client, [
            elderId,
            caregiverId,
            name.trim(),
            address.trim(),
            phone.trim(),
            latitude,
            longitude,
            is_24h_emergency,
            notes,
          ]);

          for (const specialtyName of specialties) {
            await repo.insertSpecialty(client, savedHospital.hospital_id, specialtyName);
          }

          return {
            ...savedHospital,
            specialties: specialties.map((item) => item.trim()),
          };
        });
      } catch (error) {
        throw mapHospitalError(error);
      }
    },

    deleteHospital(hospitalId, elderId) {
      return transaction(async (client) => {
        const deleted = await repo.deleteHospital(client, hospitalId, elderId);

        if (!deleted) {
          throw notFound();
        }

        return deleted;
      });
    },

    async updateHospital(hospitalId, elderId, data) {
      try {
        return await transaction(async (client) => {
          const fields = [];
          const values = [];

          const allowed = {
            name: data.name,
            address: data.address,
            phone: data.phone,
            latitude: data.latitude,
            longitude: data.longitude,
            is_24h_emergency: data.is_24h_emergency,
            notes: data.notes,
          };

          for (const [column, value] of Object.entries(allowed)) {
            if (value !== undefined) {
              values.push(
                typeof value === 'string' && ['name', 'address', 'phone'].includes(column)
                  ? value.trim()
                  : value
              );

              fields.push(`${column} = $${values.length}`);
            }
          }

          const updatedHospital = fields.length
            ? await repo.updateHospitalFields(client, hospitalId, elderId, fields, values)
            : await repo.findHospitalForElder(client, hospitalId, elderId);

          if (!updatedHospital) {
            throw notFound();
          }

          if (data.specialties !== undefined) {
            await repo.clearSpecialties(client, hospitalId);

            for (const specialtyName of data.specialties) {
              await repo.insertSpecialty(client, hospitalId, specialtyName);
            }
          }

          return {
            ...updatedHospital,
            specialties: await repo.listSpecialtyNames(client, hospitalId),
          };
        });
      } catch (error) {
        throw mapHospitalError(error);
      }
    },

    // Emits saved_hospitals_synced to the elder and every approved caregiver
    // after the write has committed. A socket failure never fails the request.
    async publishSync(elderId) {
      const payload = { elder_id: elderId };

      try {
        socket.toElder(elderId, EVENTS.SAVED_HOSPITALS_SYNCED, payload);

        const caregiverIds = await repo.findApprovedCaregiverIds(elderId);

        for (const caregiverId of caregiverIds) {
          socket.toCaregiver(caregiverId, EVENTS.SAVED_HOSPITALS_SYNCED, payload);
        }
      } catch (error) {
        console.error('[HOSPITAL SYNC] Notification failed:', error.message);
      }
    },
  };
}
