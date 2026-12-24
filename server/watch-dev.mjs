/**
 * Custom dev watcher for the Iodine server.
 *
 * Behaves like `tsx watch src/index.ts` but defers restarts while an agent
 * SSE turn is in progress. Without this, a write_file tool call triggers a
 * tsx restart mid-turn, killing the SSE stream before the agent can make
 * further edits in the same turn.
 *
 * Mechanism: the /agent/chat route writes AGENT_LOCK_FILE (tmpdir) when a
 * turn starts and deletes it when it ends; running background subagents hold
 * it too. This watcher polls that file before restarting; if it exists the
 * restart is held until it is removed or the LOCK_TIMEOUT elapses. A lock left
 * by a process that no longer exists is ignored.
 */

import { spawn } from 'child_process';
import { watch, existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(__dirname, 'src');
const LOCK_FILE = join(tmpdir(), 'iodine-agent.lock');
// Safety ceiling, just above the 60-minute maximum subagent run time.
const LOCK_TIMEOUT_MS = 65 * 60_000;

/** True when the lock file exists and the server process that wrote it is still alive. */
function lockHeld() {
  if (!existsSync(LOCK_FILE)) return false;
  try {
    const pid = Number(readFileSync(LOCK_FILE, 'utf-8'));
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return err?.code === 'EPERM';
  }
}

let proc = null;

// With `shell: true`, proc is a wrapper shell. On Windows, proc.kill() only kills
// that cmd.exe and leaves tsx running (holding the port), so kill the whole tree.
function killTree(child, signal = 'SIGTERM') {
  if (!child) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    // Signal the whole group: killing only the wrapper shell orphans the node
    // server, which keeps the port and makes every later restart fail.
    try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
  }
}
let pendingRestart = false;
let changeTimer = null;
let pollTimer = null;
let pollStart = 0;

// Crash recovery: restart after an unexpected exit, but give up after repeated
// crashes shortly after startup (e.g. a syntax error) until the next file change.
const CRASH_RESTART_DELAY_MS = 1000;
const QUICK_CRASH_WINDOW_MS = 5000;
const MAX_QUICK_CRASHES = 3;
let startedAt = 0;
let quickCrashes = 0;
let crashTimer = null;

function startServer() {
  clearTimeout(crashTimer);
  startedAt = Date.now();
  proc = spawn('tsx', ['src/index.ts'], {
    stdio: 'inherit',
    shell: true,
    // Own process group on POSIX so killTree can signal tsx and its node child together.
    detached: process.platform !== 'win32',
    cwd: __dirname,
    env: { ...process.env },
  });
  proc.on('exit', (code, signal) => {
    proc = null;
    if (pendingRestart) {
      pendingRestart = false;
      quickCrashes = 0;
      startServer();
      return;
    }
    console.log(`\n[watch] server exited unexpectedly (code=${code}, signal=${signal}) — see ~/.iodine/server-crash.log`);
    quickCrashes = Date.now() - startedAt < QUICK_CRASH_WINDOW_MS ? quickCrashes + 1 : 0;
    if (quickCrashes >= MAX_QUICK_CRASHES) {
      console.log('[watch] server keeps crashing on startup — waiting for a file change');
      quickCrashes = 0;
      return;
    }
    crashTimer = setTimeout(startServer, CRASH_RESTART_DELAY_MS);
  });
}

function doRestart() {
  clearTimeout(pollTimer);
  const elapsed = Date.now() - pollStart;
  if (lockHeld() && elapsed < LOCK_TIMEOUT_MS) {
    process.stdout.write('\r[watch] agent turn or subagent in progress — holding restart...');
    pollTimer = setTimeout(doRestart, 1000);
    return;
  }
  if (elapsed >= LOCK_TIMEOUT_MS) {
    console.log('\n[watch] lock timeout — restarting anyway');
  } else {
    process.stdout.write('\n');
  }
  pendingRestart = true;
  if (proc) {
    const stopping = proc;
    killTree(stopping, 'SIGTERM');
    // Force-kill if the process doesn't exit cleanly within 5 s. Only target the
    // process being stopped: by then `proc` is usually the replacement server.
    setTimeout(() => { if (proc === stopping) killTree(stopping, 'SIGKILL'); }, 5000);
  } else {
    startServer();
  }
}

function scheduleRestart() {
  clearTimeout(changeTimer);
  clearTimeout(pollTimer);
  changeTimer = setTimeout(() => {
    pollStart = Date.now();
    doRestart();
  }, 300); // 300 ms debounce to coalesce rapid saves
}

// Forward signals so concurrently/npm can tear down the whole tree cleanly.
process.on('SIGTERM', () => { killTree(proc); process.exit(0); });
process.on('SIGINT',  () => { killTree(proc); process.exit(0); });

startServer();

watch(SRC_DIR, { recursive: true }, (_, filename) => {
  if (filename?.endsWith('.ts')) scheduleRestart();
});

console.log('[watch] iodine server — watching', SRC_DIR);
