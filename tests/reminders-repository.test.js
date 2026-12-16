import test from 'node:test';
import assert from 'node:assert/strict';

import {
  listRemindersForDate,
  createReminder,
  updateReminder,
  deleteReminder,
  setRemainingPills,
  findDoseActorName,
  findReminderForUpdate,
} from '../src/features/reminders/reminders-repository.js';

function createFakeClient(rows = []) {
  const calls = [];

  return {
    calls,

    async query(sql, params) {
      calls.push({ sql, params });
      return { rows };
    },
  };
}

test('listRemindersForDate filters by elder and active date', async () => {
  const client = createFakeClient([{ reminder_id: 'r1' }]);

  const rows = await listRemindersForDate('elder-1', '2026-12-16', client);

  assert.equal(rows.length, 1);
  assert.match(client.calls[0].sql, /user_id = \$1/);
  assert.match(client.calls[0].sql, /start_date <= \$2::date/);
  assert.deepEqual(client.calls[0].params, ['elder-1', '2026-12-16']);
});

test('createReminder passes values as SQL parameters', async () => {
  const client = createFakeClient([{ reminder_id: 'r1' }]);

  await createReminder(
    {
      elderId: 'elder-1',
      caregiverId: 'caregiver-1',
      type: 'med',
      title: 'Medicine',
      scheduledTime: '08:30',
      remainingPills: 10,
    },
    client
  );

  assert.match(client.calls[0].sql, /INSERT INTO reminder/);
  assert.deepEqual(client.calls[0].params, [
    'elder-1',
    'caregiver-1',
    'med',
    'Medicine',
    null,
    null,
    '08:30',
    'daily',
    null,
    null,
    10,
  ]);
});

test('updateReminder updates only allowed fields', async () => {
  const client = createFakeClient([{ reminder_id: 'r1' }]);

  await updateReminder(
    'r1',
    'elder-1',
    {
      title: 'Updated medicine',
      remainingPills: 99,
      user_id: 'elder-2',
    },
    client
  );

  assert.match(client.calls[0].sql, /title = \$3/);
  assert.doesNotMatch(client.calls[0].sql, /remaining_pills/);
  assert.doesNotMatch(client.calls[0].sql, /user_id = \$3/);
  assert.deepEqual(client.calls[0].params, ['r1', 'elder-1', 'Updated medicine']);
});

test('deleteReminder scopes deletion to the requested elder', async () => {
  const client = createFakeClient([{ reminder_id: 'r1', user_id: 'elder-1' }]);

  await deleteReminder('r1', 'elder-1', client);

  assert.match(client.calls[0].sql, /reminder_id = \$1/);
  assert.match(client.calls[0].sql, /user_id = \$2/);
  assert.deepEqual(client.calls[0].params, ['r1', 'elder-1']);
});

test('setRemainingPills updates medication reminders only', async () => {
  const client = createFakeClient([{ reminder_id: 'r1', remaining_pills: 20 }]);

  await setRemainingPills('r1', 'elder-1', 20, client);

  assert.match(client.calls[0].sql, /type = 'med'/);
  assert.deepEqual(client.calls[0].params, [20, 'r1', 'elder-1']);
});

test('findDoseActorName uses the authenticated role and actor ID', async () => {
  const caregiverClient = createFakeClient([{ name: 'Verified Caregiver' }]);
  const elderClient = createFakeClient([{ name: 'Verified Elder' }]);

  assert.equal(
    await findDoseActorName('caregiver-1', 'family', caregiverClient),
    'Verified Caregiver'
  );
  assert.match(caregiverClient.calls[0].sql, /FROM caregiver/);
  assert.deepEqual(caregiverClient.calls[0].params, ['caregiver-1']);

  assert.equal(await findDoseActorName('elder-1', 'elder', elderClient), 'Verified Elder');
  assert.match(elderClient.calls[0].sql, /FROM elder_user/);
  assert.deepEqual(elderClient.calls[0].params, ['elder-1']);
});

test('findReminderForUpdate locks any reminder type, scoped to the elder', async () => {
  const client = createFakeClient([{ reminder_id: 'r1', type: 'routine' }]);

  await findReminderForUpdate(client, 'r1', 'elder-1');

  assert.doesNotMatch(client.calls[0].sql, /type\s*=/);
  assert.match(client.calls[0].sql, /FOR UPDATE/);
  assert.deepEqual(client.calls[0].params, ['r1', 'elder-1']);
});
