import 'dotenv/config';
import { app } from './app.js';

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);

app.listen(PORT, HOST, () => {
  console.log(`[server] elderly-assistant-api listening on http://${HOST}:${PORT}`);
});
