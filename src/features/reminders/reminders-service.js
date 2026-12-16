import { withTransaction } from '../../infra/db.js';
import { AppError } from '../../middleware/error-handler.js';

import * as repository from './reminders-repository.js';

export function createRemindersService({ repo = repository, transaction = withTransaction } = {}) {
  return {
    getReminders(elderId, date) {
      return repo.listRemindersForDate(elderId, date);
    },

    getReminderElder(reminderId) {
      return repo.findReminderOwner(reminderId);
    },

    addReminder(data) {
      return repo.createReminder(data);
    },

    editReminder(reminderId, elderId, fields) {
      return repo.updateReminder(reminderId, elderId, fields);
    },

    removeReminder(reminderId, elderId) {
      return repo.deleteReminder(reminderId, elderId);
    },

    async logDose(reminderId, elderId, requestedStatus, actorId, actorRole) {
      return transaction(async (client) => {
        const current = await repo.findReminderForUpdate(client, reminderId, elderId);

        if (!current) {
          throw new AppError(
            404,
            'MEDICATION_REMINDER_NOT_FOUND',
            'تذكير الدواء غير موجود',
            'Medication reminder not found'
          );
        }

        const actorName = await repo.findDoseActorName(actorId, actorRole, client);

        if (!actorName) {
          throw new AppError(
            404,
            'DOSE_ACTOR_NOT_FOUND',
            'حساب المستخدم غير موجود',
            'Dose actor account was not found'
          );
        }

        const previousStatus = current.status;
        const transitioned = previousStatus !== requestedStatus;

        // Only medication reminders track stock. A routine reminder keeps whatever
        // remaining_pills it already has and never changes it or raises low-stock.
        const tracksStock = current.type === 'med';
        let nextPills = current.remaining_pills;

        if (tracksStock && transitioned && current.remaining_pills !== null) {
          if (requestedStatus === 'completed') {
            if (current.remaining_pills <= 0) {
              throw new AppError(
                409,
                'NO_REMAINING_PILLS',
                'لا توجد أقراص متبقية لهذا الدواء',
                'No remaining pills are available'
              );
            }

            nextPills = current.remaining_pills - 1;
          } else if (previousStatus === 'completed') {
            nextPills = current.remaining_pills + 1;
          }
        }

        const reminder = await repo.updateDoseStatus(
          reminderId,
          elderId,
          {
            status: requestedStatus,
            remainingPills: nextPills,
            loggedBy: actorRole,
            loggedByName: actorName,
          },
          client
        );

        const lowStock =
          tracksStock &&
          requestedStatus === 'completed' &&
          transitioned &&
          reminder.remaining_pills !== null &&
          reminder.remaining_pills <= 5;

        if (lowStock) {
          await repo.createLowStockNotification(reminder, client);
        }

        return { reminder, lowStock };
      });
    },

    refillMedication(reminderId, elderId, remainingPills) {
      return repo.setRemainingPills(reminderId, elderId, remainingPills);
    },
  };
}

const remindersService = createRemindersService();

export const {
  getReminders,
  getReminderElder,
  addReminder,
  editReminder,
  removeReminder,
  logDose,
  refillMedication,
} = remindersService;
