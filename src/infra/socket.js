import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Emitter } from '@socket.io/redis-emitter';
import { ALLOWED_EVENT_SET, EVENTS } from './events.js';

export function resolveUserRoom(user) {
  if (user.role === 'elder') {
    return `elder:${user.user_id}`;
  }
  if (user.role === 'family') {
    return `caregiver:${user.user_id}`;
  }
  return null;
}

function extractHandshakeToken(handshake) {
  const authToken = handshake?.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.replace(/^Bearer\s+/i, '').trim();
  }

  const header = handshake?.headers?.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }

  return null;
}

function assertAllowedEvent(event) {
  if (!ALLOWED_EVENT_SET.has(event)) {
    throw new Error(`Unknown Socket.io event: ${event}`);
  }
}

export function createNoopSocketGateway() {
  return {
    io: null,
    toElder(_elderId, event) {
      assertAllowedEvent(event);
    },
    toCaregiver(_caregiverId, event) {
      assertAllowedEvent(event);
    },
    toRoom(_room, event) {
      assertAllowedEvent(event);
    },
    async close() {},
  };
}

export function createSocketGateway(
  httpServer,
  { verifyToken, corsOrigin = '*', pubClient = null, subClient = null }
) {
  const io = new Server(httpServer, {
    cors: { origin: corsOrigin },
    transports: ['websocket', 'polling'],
  });

  if (pubClient && subClient) {
    io.adapter(createAdapter(pubClient, subClient));
  }

  io.use((socket, next) => {
    const token = extractHandshakeToken(socket.handshake);
    if (!token) {
      return next(new Error('UNAUTHORIZED'));
    }

    try {
      const user = verifyToken(token);
      const room = resolveUserRoom(user);
      if (!room) {
        return next(new Error('FORBIDDEN'));
      }
      socket.data.user = user;
      socket.data.room = room;
      return next();
    } catch {
      return next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    const { user, room } = socket.data;
    socket.join(room);
    socket.emit(EVENTS.CONNECTION_ACK, {
      user_id: user.user_id,
      room,
      connected_at: new Date().toISOString(),
    });
  });

  return {
    io,
    toElder(elderId, event, payload) {
      assertAllowedEvent(event);
      io.to(`elder:${elderId}`).emit(event, payload);
    },
    toCaregiver(caregiverId, event, payload) {
      assertAllowedEvent(event);
      io.to(`caregiver:${caregiverId}`).emit(event, payload);
    },
    toRoom(room, event, payload) {
      assertAllowedEvent(event);
      io.to(room).emit(event, payload);
    },
    async close() {
      await new Promise((resolve) => io.close(resolve));
    },
  };
}

export function createRedisSocketEmitter(redisClient) {
  const emitter = new Emitter(redisClient);

  return {
    io: null,
    toElder(elderId, event, payload) {
      assertAllowedEvent(event);
      emitter.to(`elder:${elderId}`).emit(event, payload);
    },
    toCaregiver(caregiverId, event, payload) {
      assertAllowedEvent(event);
      emitter.to(`caregiver:${caregiverId}`).emit(event, payload);
    },
    toRoom(room, event, payload) {
      assertAllowedEvent(event);
      emitter.to(room).emit(event, payload);
    },
    async close() {},
  };
}
