// Real Socket.IO round trips against the shared gateway (src/infra/socket.js).
// socket.io-client is not a dependency, so this speaks the Socket.IO (EIO v4)
// wire protocol over Node's built-in WebSocket. It needs no database or Redis:
// the server binds to an ephemeral loopback port and everything is closed in
// `finally`/`after` even when an assertion fails.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSocketGateway } from '../src/infra/socket.js';
import { createJwtTokenProvider, verifyAccessToken } from '../src/infra/jwt.js';
import { EVENTS } from '../src/infra/events.js';

const ELDER_A = '10000000-0000-4000-8000-00000000000a';
const ELDER_B = '10000000-0000-4000-8000-00000000000b';
const CAREGIVER_A = '20000000-0000-4000-8000-00000000000a';
const CAREGIVER_B = '20000000-0000-4000-8000-00000000000b';
const ADMIN = '30000000-0000-4000-8000-000000000001';

const ACCESS_SECRET = 'socket-test-access-secret-123456';
const tokens = createJwtTokenProvider({
  accessSecret: ACCESS_SECRET,
  refreshSecret: 'socket-test-refresh-secret-123456',
});
const tokenFor = (role, userId) =>
  tokens.issueAccess({ user_id: userId, role, phone: '+201000000001' });

let httpServer;
let gateway;
let port;
const clients = new Set();

before(async () => {
  httpServer = http.createServer();
  gateway = createSocketGateway(httpServer, {
    verifyToken: (token) => verifyAccessToken(token, ACCESS_SECRET),
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  port = httpServer.address().port;
});

after(async () => {
  for (const client of clients) client.close();
  await gateway.close();
  if (httpServer.listening) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

// Minimal Socket.IO client. Resolves once the namespace connect packet arrives.
function connect(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const received = [];
    const client = {
      received,
      close: () => ws.close(),
      emit: (event, ...args) => ws.send(`42${JSON.stringify([event, ...args])}`),
    };
    clients.add(client);

    const timer = setTimeout(() => reject(new Error('socket connect timeout')), 4000);
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('websocket error'));
    });
    ws.addEventListener('message', (message) => {
      const data = String(message.data);
      if (data.startsWith('0')) {
        ws.send(`40${JSON.stringify(token ? { token } : {})}`);
      } else if (data === '2') {
        ws.send('3');
      } else if (data.startsWith('44')) {
        clearTimeout(timer);
        resolve({ ...client, rejected: JSON.parse(data.slice(2)).message });
      } else if (data.startsWith('42')) {
        const [event, payload] = JSON.parse(data.slice(2));
        received.push({ event, payload });
        if (event === EVENTS.CONNECTION_ACK) {
          clearTimeout(timer);
          resolve(client);
        }
      }
    });
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const eventsOf = (client, name) => client.received.filter((entry) => entry.event === name);

test('socket auth: missing, forged and admin tokens are rejected before joining any room', async () => {
  const anonymous = await connect(null);
  assert.equal(anonymous.rejected, 'UNAUTHORIZED');

  const forged = await connect('not.a.valid.jwt');
  assert.equal(forged.rejected, 'UNAUTHORIZED');

  const admin = await connect(tokenFor('admin', ADMIN));
  assert.equal(admin.rejected, 'FORBIDDEN');
});

test('socket rooms: connection_ack names only the caller’s own room', async () => {
  const elder = await connect(tokenFor('elder', ELDER_A));
  const caregiver = await connect(tokenFor('family', CAREGIVER_A));

  assert.equal(eventsOf(elder, EVENTS.CONNECTION_ACK)[0].payload.room, `elder:${ELDER_A}`);
  assert.equal(
    eventsOf(caregiver, EVENTS.CONNECTION_ACK)[0].payload.room,
    `caregiver:${CAREGIVER_A}`
  );
});

test('socket fan-out: DEMO-3 events reach only the authorized rooms', async () => {
  const elderA = await connect(tokenFor('elder', ELDER_A));
  const elderB = await connect(tokenFor('elder', ELDER_B));
  const caregiverA = await connect(tokenFor('family', CAREGIVER_A));
  const caregiverB = await connect(tokenFor('family', CAREGIVER_B));

  const statusPayload = {
    elder_id: ELDER_A,
    status: 'checked_in',
    mood: 'happy',
    updated_at: new Date().toISOString(),
  };
  // Same calls the DEMO-3 routes make: toElder for the elder, toCaregiver per
  // linked caregiver (here only caregiver A is linked to elder A).
  gateway.toElder(ELDER_A, EVENTS.ELDER_STATUS_UPDATE, statusPayload);
  gateway.toCaregiver(CAREGIVER_A, EVENTS.ELDER_STATUS_UPDATE, statusPayload);
  gateway.toElder(ELDER_A, EVENTS.SAVED_HOSPITALS_SYNCED, { elder_id: ELDER_A });
  await settle();

  assert.deepEqual(eventsOf(elderA, EVENTS.ELDER_STATUS_UPDATE)[0].payload, statusPayload);
  assert.deepEqual(eventsOf(caregiverA, EVENTS.ELDER_STATUS_UPDATE)[0].payload, statusPayload);
  assert.equal(eventsOf(elderA, EVENTS.SAVED_HOSPITALS_SYNCED).length, 1);

  for (const outsider of [elderB, caregiverB]) {
    assert.equal(eventsOf(outsider, EVENTS.ELDER_STATUS_UPDATE).length, 0);
    assert.equal(eventsOf(outsider, EVENTS.SAVED_HOSPITALS_SYNCED).length, 0);
  }
  // The caregiver room never receives the elder-only emission.
  assert.equal(eventsOf(caregiverA, EVENTS.SAVED_HOSPITALS_SYNCED).length, 0);
});

test('socket rooms: a client cannot join another elder’s room by asking', async () => {
  const intruder = await connect(tokenFor('elder', ELDER_B));
  const victim = await connect(tokenFor('elder', ELDER_A));

  // The gateway registers no join handler; room membership comes only from the
  // verified token. Try the obvious requests and confirm nothing leaks.
  intruder.emit('join', `elder:${ELDER_A}`);
  intruder.emit('join_room', { room: `elder:${ELDER_A}` });
  intruder.emit('subscribe', { elder_id: ELDER_A });
  await settle();

  const payload = { reminder_id: 'r1', elder_id: ELDER_A };
  gateway.toElder(ELDER_A, EVENTS.REMINDER_REMOVED, payload);
  await settle();

  assert.equal(eventsOf(victim, EVENTS.REMINDER_REMOVED).length, 1);
  assert.equal(eventsOf(intruder, EVENTS.REMINDER_REMOVED).length, 0);
});

test('socket registry: unknown event names are refused by the shared gateway', () => {
  assert.throws(() => gateway.toElder(ELDER_A, 'not_a_registered_event', {}), /Unknown Socket.io/);
});
