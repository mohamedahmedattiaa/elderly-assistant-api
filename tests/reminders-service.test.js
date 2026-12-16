import test from 'node:test';
import assert from 'node:assert/strict';

import { createRemindersService } from '../src/features/reminders/reminders-service.js';

function createHarness(initialReminder) {
  let reminder = { ...initialReminder };
  const notifications = [];
  const calls = [];
  let transactionCompleted = false;

  const repo = {
    async findReminderForUpdate(_client, reminderId, elderId) {
      calls.push(['find', reminderId, elderId]);
      return reminder ? { ...reminder } : null;
    },

    async findDoseActorName(actorId, role, _client) {
      calls.push(['actor', actorId, role]);
      return role === 'family' ? 'Verified Caregiver' : 'Verified Elder';
    },

    async updateDoseStatus(reminderId, elderId, data, _client) {
      calls.push(['update', reminderId, elderId, data]);
      reminder = {
        ...reminder,
        status: data.status,
        remaining_pills: data.remainingPills,
      };
      return { ...reminder };
    },

    async createLowStockNotification(updatedReminder, _client) {
      notifications.push({ ...updatedReminder });
    },
  };

  const transaction = async (callback) => {
    const result = await callback({ fake: true });
    transactionCompleted = true;
    return result;
  };

  return {
    service: createRemindersService({ repo, transaction }),
    calls,
    notifications,
    getReminder: () => ({ ...reminder }),
    transactionCompleted: () => transactionCompleted,
  };
}

test('logging a completed dose decrements pills once', async () => {
  const h = createHarness({
    reminder_id: 'r1',
    user_id: 'e1',
    status: 'pending',
    remaining_pills: 10,
    title: 'Medicine',
  });

  const result = await h.service.logDose('r1', 'e1', 'completed', 'c1', 'family');

  assert.equal(result.reminder.remaining_pills, 9);
  assert.equal(h.getReminder().remaining_pills, 9);
  assert.equal(result.lowStock, false);
  assert.equal(h.transactionCompleted(), true);
  assert.equal(h.calls[2][3].loggedBy, 'family');
  assert.equal(h.calls[2][3].loggedByName, 'Verified Caregiver');
});

test('repeating completed status does not decrement pills again', async () => {
  const h = createHarness({
    reminder_id: 'r1',
    user_id: 'e1',
    status: 'completed',
    remaining_pills: 9,
    title: 'Medicine',
  });

  await h.service.logDose('r1', 'e1', 'completed', 'c1', 'family');

  assert.equal(h.getReminder().remaining_pills, 9);
});

test('changing completed back to pending restores one pill', async () => {
  const h = createHarness({
    reminder_id: 'r1',
    user_id: 'e1',
    status: 'completed',
    remaining_pills: 9,
    title: 'Medicine',
  });

  await h.service.logDose('r1', 'e1', 'pending', 'c1', 'family');

  assert.equal(h.getReminder().remaining_pills, 10);
});

test('low stock creates a notification inside the transaction', async () => {
  const h = createHarness({
    reminder_id: 'r1',
    user_id: 'e1',
    status: 'pending',
    remaining_pills: 6,
    title: 'Medicine',
  });

  const result = await h.service.logDose('r1', 'e1', 'completed', 'c1', 'family');

  assert.equal(result.lowStock, true);
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].remaining_pills, 5);
});

test('zero remaining pills rejects dose completion', async () => {
  const h = createHarness({
    reminder_id: 'r1',
    user_id: 'e1',
    status: 'pending',
    remaining_pills: 0,
    title: 'Medicine',
  });

  await assert.rejects(
    h.service.logDose('r1', 'e1', 'completed', 'c1', 'family'),
    (error) => error.code === 'NO_REMAINING_PILLS' && error.status === 409
  );
});
