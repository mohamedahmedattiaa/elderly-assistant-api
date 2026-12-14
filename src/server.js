
import 'dotenv/config';
import { createServer } from 'node:http';
import { app } from './app.js';
import { initializeSocket } from './infra/socket.js';

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);

const server = createServer(app);

initializeSocket(server);

server.listen(PORT, HOST, () => {
  console.log(`[server] elderly-assistant-api listening on http://${HOST}:${PORT}`);
});
