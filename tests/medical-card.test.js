import test from 'node:test';
import assert from 'node:assert/strict';
import { requireMobileClientAuthorization } from '../src/middleware/rbac.js';

function runGate(user) {
  let received = 'not-called';
  requireMobileClientAuthorization({ user }, {}, (error) => {
    received = error;
  });
  return received;
}

test('a web-portal caregiver is refused with WEB_PORTAL_READ_ONLY', () => {
  const error = runGate({ role: 'family', user_id: 'caregiver-1', client_type: 'web' });

  assert.equal(error.status, 403);
  assert.equal(error.code, 'WEB_PORTAL_READ_ONLY');
  assert.equal(typeof error.messageAr, 'string');
  assert.equal(typeof error.messageEn, 'string');
});

test('mobile and legacy (no claim) caregivers pass the gate', () => {
  assert.equal(runGate({ role: 'family', user_id: 'c', client_type: 'mobile' }), undefined);
  assert.equal(runGate({ role: 'family', user_id: 'c' }), undefined);
});

test('an unrecognised client type fails closed for caregivers', () => {
  const error = runGate({ role: 'family', user_id: 'c', client_type: 'desktop' });
  assert.equal(error.code, 'WEB_PORTAL_READ_ONLY');
});

test('elders and admins are not affected by the gate', () => {
  assert.equal(runGate({ role: 'elder', user_id: 'e', client_type: 'web' }), undefined);
  assert.equal(runGate({ role: 'admin', user_id: 'a', client_type: 'web' }), undefined);
});

test('the gate ignores request headers and body entirely', () => {
  let received = 'not-called';
  requireMobileClientAuthorization(
    {
      user: { role: 'family', user_id: 'c', client_type: 'web' },
      headers: { 'x-client-type': 'mobile' },
      body: { client_type: 'mobile' },
      get: () => 'mobile',
    },
    {},
    (error) => {
      received = error;
    }
  );
  assert.equal(received.code, 'WEB_PORTAL_READ_ONLY');
});
