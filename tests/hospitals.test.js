import test from 'node:test';
import assert from 'node:assert/strict';
import { validateHospitalData } from '../src/features/hospitals/hospitals-schemas.js';

test('hospital specialties are trimmed and de-duplicated case-insensitively', () => {
  const data = {
    name: 'Clinic',
    address: '1 Main Street',
    phone: '+20 2 1234 5678',
    latitude: 30,
    longitude: 31,
    specialties: [' Cardiology ', 'cardiology', 'Neurology'],
  };

  validateHospitalData(data);

  assert.deepEqual(data.specialties, ['Cardiology', 'Neurology']);
});

test('empty hospital updates are rejected', () => {
  assert.throws(
    () => validateHospitalData({}, { partial: true }),
    (error) => error.status === 400 && error.code === 'INVALID_HOSPITAL_DATA'
  );
});
