import { unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * While this file exists, the dev watcher (`watch-dev.mjs`) holds server restarts, so an agent
 * editing server files doesn't kill its own turn or a running subagent.
 */
export const AGENT_LOCK_FILE = join(tmpdir(), 'iodine-agent.lock');

/**
 * Returns a `hold` function for a reference-counted lock file: the file exists while at least
 * one holder hasn't released. Each release function is safe to call more than once. A null
 * file counts holders without touching the disk.
 */
export function createAgentLock(file: string | null): () => () => void {
  let holders = 0;
  return () => {
    if (holders++ === 0 && file) {
      try { writeFileSync(file, String(process.pid), 'utf-8'); } catch { /* best effort */ }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--holders === 0 && file) {
        try { unlinkSync(file); } catch { /* already gone */ }
      }
    };
  };
}

/**
 * Held by chat turns and running subagents. Disabled under Vitest: a test process shares the
 * real lock path, and its release would delete the dev server's lock mid-turn.
 */
export const holdAgentLock = createAgentLock(process.env.VITEST ? null : AGENT_LOCK_FILE);
