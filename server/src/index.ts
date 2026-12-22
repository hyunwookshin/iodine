import path from 'path';
import os from 'os';
import fs from 'fs';
import { createServer } from 'http';
import dotenv from 'dotenv';
import { createApp } from './app';
import { setupTerminalWebSocket } from './terminal';
import { setupMeetingRelay } from './meeting';

// The server runs from server/, but the .env documented in .env.example sits at the repo root.
dotenv.config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });

// Record fatal errors to disk before exiting. Dev output goes to whichever
// terminal ran `npm run dev`, so a crash trace is otherwise easy to lose.
const CRASH_LOG = path.join(os.homedir(), '.iodine', 'server-crash.log');
function logFatal(kind: string, err: unknown) {
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  const entry = `[${new Date().toISOString()}] pid=${process.pid} ${kind}\n${detail}\n\n`;
  console.error(entry);
  try {
    fs.mkdirSync(path.dirname(CRASH_LOG), { recursive: true });
    fs.appendFileSync(CRASH_LOG, entry);
  } catch { /* best effort */ }
}
process.on('uncaughtException', err => { logFatal('uncaughtException', err); process.exit(1); });
process.on('unhandledRejection', err => { logFatal('unhandledRejection', err); process.exit(1); });

const PORT = Number(process.env.PORT) || 3001;
const app = createApp();
const server = createServer(app);
setupTerminalWebSocket(server);
setupMeetingRelay(server);

// Disable the default socket timeout so long-running SSE streams (agent loops,
// AI summary generation) are not dropped while the server is working silently.
server.timeout = 0;
server.requestTimeout = 0;

server.listen(PORT, () => {
  console.log(`Iodine server running at http://localhost:${PORT}`);
});
