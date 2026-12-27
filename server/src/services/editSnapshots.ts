import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { validatePath, writeFileContent } from './fileSystem';
import { withFileLock } from './fileLocks';
import { getAttributionStore } from './attribution';

const MAX_SNAPSHOT_BYTES = 1024 * 1024;

interface EditSnapshot {
  path: string;
  /** False when the agent created the file, so reverting means deleting it. */
  existed: boolean;
  before: string;
  /** Hash of the file right after the edit, so a later revert can tell if it changed since. */
  afterHash: string;
  tool: string;
  timestamp: number;
}

function hash(text: string): string {
  return crypto.createHash('md5').update(text).digest('hex');
}

function snapshotDir(workspacePath: string): string {
  return path.join(os.homedir(), '.iodine', hash(workspacePath), 'edits');
}

function snapshotFile(workspacePath: string, toolCallId: string): string {
  return path.join(snapshotDir(workspacePath), `${toolCallId}.json`);
}

/** Pass the content about to be written — afterHash has to match what lands on disk. */
export async function saveSnapshot(
  workspacePath: string,
  toolCallId: string,
  absolutePath: string,
  nextContent: string,
  tool: string,
): Promise<void> {
  let before = '';
  let existed = true;
  try {
    before = await fs.promises.readFile(absolutePath, 'utf-8');
  } catch (err) {
    // Only ENOENT means the agent is creating the file. Any other read error would
    // make revert delete a file that was already there.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
    existed = false;
  }
  if (Buffer.byteLength(before, 'utf-8') > MAX_SNAPSHOT_BYTES) return;

  const snapshot: EditSnapshot = {
    path: absolutePath,
    existed,
    before,
    afterHash: hash(nextContent),
    tool,
    timestamp: Date.now(),
  };
  const dir = snapshotDir(workspacePath);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(snapshotFile(workspacePath, toolCallId), JSON.stringify(snapshot), 'utf-8');
}

export type RevertResult =
  | { outcome: 'not-found' }
  | { outcome: 'stale'; path: string }
  | { outcome: 'reverted'; path: string }
  | { outcome: 'deleted'; path: string };

async function readSnapshot(workspacePath: string, toolCallId: string): Promise<EditSnapshot | null> {
  try {
    const raw = await fs.promises.readFile(snapshotFile(workspacePath, toolCallId), 'utf-8');
    return JSON.parse(raw) as EditSnapshot;
  } catch {
    return null;
  }
}

async function currentHash(absolutePath: string): Promise<string> {
  try {
    return hash(await fs.promises.readFile(absolutePath, 'utf-8'));
  } catch {
    return '';
  }
}

export async function revertEdit(workspacePath: string, toolCallId: string, force: boolean, cacheRoot?: string): Promise<RevertResult> {
  const snapshot = await readSnapshot(workspacePath, toolCallId);
  if (!snapshot) return { outcome: 'not-found' };

  validatePath(snapshot.path, workspacePath);
  return withFileLock(snapshot.path, async () => {
    if (!force && await currentHash(snapshot.path) !== snapshot.afterHash) {
      return { outcome: 'stale', path: snapshot.path };
    }

    let before = '';
    try {
      before = await fs.promises.readFile(snapshot.path, 'utf-8');
    } catch {
      before = '';
    }

    const after = snapshot.existed ? snapshot.before : '';
    if (snapshot.existed) {
      await writeFileContent(snapshot.path, snapshot.before, workspacePath);
    } else {
      await fs.promises.rm(snapshot.path, { force: true });
    }
    await fs.promises.rm(snapshotFile(workspacePath, toolCallId), { force: true });

    try {
      await getAttributionStore(workspacePath, cacheRoot).recordWrite({
        filePath: snapshot.path,
        before,
        after,
        writerId: 'user',
        writer: { kind: 'user', agentLabel: 'You' },
      });
    } catch {
      // Best-effort attribution update.
    }

    return { outcome: snapshot.existed ? 'reverted' : 'deleted', path: snapshot.path };
  });
}
