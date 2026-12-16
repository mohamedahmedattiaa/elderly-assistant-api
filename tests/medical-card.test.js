import test from 'node:test';
import assert from 'node:assert/strict';
import { requireMobileClientAuthorization } from '../src/middleware/rbac.js';

test('caregiver writes fail closed while mobile-client authorization is unavailable', () => {
  let receivedError;

  requireMobileClientAuthorization(
    { user: { role: 'family', user_id: 'caregiver-1' } },
    {},
    (error) => {
      receivedError = error;
    }
  );

  assert.equal(receivedError.status, 403);
  assert.equal(receivedError.code, 'MOBILE_CLIENT_AUTHORIZATION_UNAVAILABLE');
  assert.equal(typeof receivedError.messageAr, 'string');
  assert.equal(typeof receivedError.messageEn, 'string');
});
