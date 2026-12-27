import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';
import path from 'path';

const fileLocks = new Map<string, Promise<void>>();
const heldLocks = new AsyncLocalStorage<Set<string>>();

/**
 * Resolves symlinks on the target path (or its nearest existing ancestor when the file
 * does not exist yet) so callers passing symlinked vs. real paths share one lock key.
 */
export function canonicalizeLockPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    let current = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...tail);
      } catch {
        // Continue walking up to the nearest existing ancestor.
      }
    }
  }
}

/**
 * Serializes concurrent async operations targeting the same canonical file path.
 * Re-entrant within the same async execution context so nested critical sections
 * (e.g. FileConflictGuard -> executeTool -> AttributionStore.recordWrite) run
 * atomically under a single lock acquisition without deadlocking.
 */
export async function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = canonicalizeLockPath(filePath);
  const held = heldLocks.getStore();
  if (held?.has(lockKey)) {
    return fn();
  }

  const prev = fileLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  fileLocks.set(lockKey, tail);

  await prev;
  const nextHeld = new Set(held ?? []);
  nextHeld.add(lockKey);
  try {
    return await heldLocks.run(nextHeld, fn);
  } finally {
    release();
    if (fileLocks.get(lockKey) === tail) {
      fileLocks.delete(lockKey);
    }
  }
}

