
import { Server } from 'socket.io';

let io;

export function initializeSocket(server) {
  io = new Server(server);

  // Reject all clients until elder-room access can be authorized.
  io.use((_socket, next) => {
    next(
      new Error(
        'Real-time access is disabled until authenticated room authorization is implemented'
      )
    );
  });

  return io;
}

export function getIO() {
  if (!io) {
    throw new Error('Socket.io has not been initialized');
  }

  return io;
}
