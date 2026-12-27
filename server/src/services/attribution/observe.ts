import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { getAttributionStore, MAX_TRACKED_BYTES } from './store';
import type { AttributionWriterContext } from './types';

const CLI_PENDING_TIMEOUT_MS = 60_000;

interface PendingCliWrite {
  workspacePath: string;
  cacheRoot?: string;
  toolId: string;
  absPath: string;
  relPosix: string;
  before: string;
  writer: AttributionWriterContext;
  ambiguous: boolean;
  ambiguousWith?: string;
  /** Resolves once pre-write external drift has been booked in AttributionStore. */
  ready: Promise<void>;
  timer: ReturnType<typeof setTimeout>;
}

interface CommandCaptureWindow {
  workspacePath: string;
  cacheRoot?: string;
  toolCallId: string;
  writer: AttributionWriterContext;
  /** relPosix -> snapshotted `before` content captured on first observed change. */
  capturedFiles: Map<string, { before: string; ambiguous: boolean; ambiguousWith?: string }>;
  watcher?: fs.FSWatcher;
}

const pendingCliWrites = new Map<string, PendingCliWrite>();
const inFlightCliResults = new Set<Promise<void>>();
const activeCommandWindows = new Map<string, CommandCaptureWindow>();

function toRelPosix(workspacePath: string, filePath: string): { absPath: string; relPosix: string } | null {
  const absPath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(workspacePath, filePath);
  const rel = path.relative(workspacePath, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { absPath, relPosix: rel.split(path.sep).join('/') };
}

function readTextSafe(absPath: string): string | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_TRACKED_BYTES) return null;
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) return null;
    return buf.toString('utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    return null;
  }
}

function isGitIgnored(workspacePath: string, relPosix: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('git', ['check-ignore', '-q', relPosix], { cwd: workspacePath, timeout: 2000 }, err => {
      // Exit code 0 means ignored; 1 means not ignored; other errors default to false.
      resolve(!err);
    });
  });
}

// ── External CLI (Claude Code & Antigravity) observation windows ─────────────

/**
 * Called when a Claude Code or Antigravity subagent emits a write/edit `tool_call`.
 * Synchronously snapshots the file's current content and registers the pending window
 * before awaiting any git/store I/O so fast `tool_result` events never race.
 */
export async function onCliToolCall(params: {
  workspacePath: string;
  cacheRoot?: string;
  toolId: string;
  filePath: string;
  writer: AttributionWriterContext;
}): Promise<void> {
  const resolved = toRelPosix(params.workspacePath, params.filePath);
  if (!resolved) return;

  const store = getAttributionStore(params.workspacePath, params.cacheRoot);
  const diskBefore = readTextSafe(resolved.absPath);
  if (diskBefore === null) return;

  // Check for overlapping pending CLI windows targeting the same file.
  let ambiguous = false;
  let ambiguousWith: string | undefined;
  for (const existing of pendingCliWrites.values()) {
    if (existing.absPath === resolved.absPath && existing.toolId !== params.toolId) {
      existing.ambiguous = true;
      existing.ambiguousWith = existing.ambiguousWith ?? params.writer.agentLabel ?? 'another agent';
      ambiguous = true;
      ambiguousWith = existing.writer.agentLabel ?? 'another agent';
    }
  }

  const prev = pendingCliWrites.get(params.toolId);
  if (prev) clearTimeout(prev.timer);

  // Book any pre-existing external drift asynchronously while keeping the window registered immediately.
  const ready = store.attributionFor(resolved.relPosix, diskBefore)
    .then(() => undefined)
    .catch(() => undefined);

  const timer = setTimeout(() => {
    pendingCliWrites.delete(params.toolId);
  }, CLI_PENDING_TIMEOUT_MS);
  timer.unref?.();

  pendingCliWrites.set(params.toolId, {
    workspacePath: params.workspacePath,
    cacheRoot: params.cacheRoot,
    toolId: params.toolId,
    absPath: resolved.absPath,
    relPosix: resolved.relPosix,
    before: diskBefore,
    writer: {
      ...params.writer,
      kind: 'tool',
      toolCallId: params.toolId,
    },
    ambiguous,
    ambiguousWith,
    ready,
    timer,
  });

  await ready;
}

/**
 * Called when the matching `tool_result` arrives for a Claude Code or Antigravity write tool.
 * On success, reads the updated file from disk and records attribution; on error, drops pending.
 */
export async function onCliToolResult(params: {
  toolId: string;
  error?: boolean;
}): Promise<void> {
  const pending = pendingCliWrites.get(params.toolId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingCliWrites.delete(params.toolId);

  if (params.error) return;

  const after = readTextSafe(pending.absPath);
  if (after === null) return;

  // Update any still-pending overlapping window's `before` snapshot synchronously so it
  // only claims changes made after this result landed.
  for (const other of pendingCliWrites.values()) {
    if (other.absPath === pending.absPath) {
      other.before = after;
    }
  }

  const work = (async () => {
    await pending.ready;
    const store = getAttributionStore(pending.workspacePath, pending.cacheRoot);
    await store.recordWrite({
      filePath: pending.absPath,
      before: pending.before,
      after,
      writer: {
        ...pending.writer,
        ...(pending.ambiguous ? { ambiguous: true, ambiguousWith: pending.ambiguousWith } : {}),
      },
    });
  })();

  inFlightCliResults.add(work);
  try {
    await work;
  } finally {
    inFlightCliResults.delete(work);
  }
}

/** Waits for all in-flight CLI `tool_result` attribution writes to finish persisting. */
export async function waitForPendingCliAttribution(): Promise<void> {
  while (inFlightCliResults.size > 0) {
    await Promise.allSettled([...inFlightCliResults]);
  }
}

export function clearPendingCliWritesForConversation(conversationId: string): void {
  for (const [toolId, pending] of pendingCliWrites.entries()) {
    if (pending.writer.conversationId === conversationId) {
      clearTimeout(pending.timer);
      pendingCliWrites.delete(toolId);
    }
  }
}

// ── Agent terminal command capture windows (`run_terminal_command`) ──────────

function recordObservedPathInCommandWindows(workspacePath: string, absPath: string): void {
  const resolved = toRelPosix(workspacePath, absPath);
  if (!resolved) return;
  if (resolved.relPosix.startsWith('.git/') || resolved.relPosix === '.git' || resolved.relPosix.startsWith('node_modules/')) {
    return;
  }

  const wsResolved = path.resolve(workspacePath);
  const matchingWindows: CommandCaptureWindow[] = [];
  for (const win of activeCommandWindows.values()) {
    if (path.resolve(win.workspacePath) === wsResolved) {
      matchingWindows.push(win);
    }
  }
  if (matchingWindows.length === 0) return;

  // Credit the first window that sees this path; if another command window is already
  // capturing the same path, mark it ambiguous.
  let owner: CommandCaptureWindow | undefined;
  for (const win of matchingWindows) {
    if (win.capturedFiles.has(resolved.relPosix)) {
      owner = win;
      break;
    }
  }

  if (owner) {
    for (const other of matchingWindows) {
      if (other !== owner) {
        const entry = owner.capturedFiles.get(resolved.relPosix)!;
        entry.ambiguous = true;
        entry.ambiguousWith = entry.ambiguousWith ?? other.writer.agentLabel ?? 'another agent';
      }
    }
    return;
  }

  const first = matchingWindows[0];
  const store = getAttributionStore(first.workspacePath, first.cacheRoot);
  const cachedBefore = store.getLastKnownContent(resolved.relPosix);
  const ambiguous = matchingWindows.length > 1;
  const ambiguousWith = ambiguous
    ? matchingWindows[1].writer.agentLabel ?? 'another agent'
    : undefined;

  // Store cached `before` if available, else empty sentinel (endCommandCapture will read HEAD lazily).
  first.capturedFiles.set(resolved.relPosix, {
    before: cachedBefore ?? '\x01LAZY_HEAD',
    ambiguous,
    ambiguousWith,
  });
}

/**
 * Opens a command capture window for `run_terminal_command`.
 * Watches workspace file changes while the command runs so edits from `sed -i`,
 * code generators, and formatters are attributed to that agent's tool call.
 */
export function beginCommandCapture(params: {
  workspacePath: string;
  cacheRoot?: string;
  toolCallId: string;
  writer: AttributionWriterContext;
}): void {
  if (!params.workspacePath) return;
  const win: CommandCaptureWindow = {
    workspacePath: params.workspacePath,
    cacheRoot: params.cacheRoot,
    toolCallId: params.toolCallId,
    writer: {
      ...params.writer,
      kind: 'command',
      toolCallId: params.toolCallId,
      toolName: params.writer.toolName ?? 'run_terminal_command',
    },
    capturedFiles: new Map(),
  };

  try {
    win.watcher = fs.watch(params.workspacePath, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const absPath = path.join(params.workspacePath, filename);
      recordObservedPathInCommandWindows(params.workspacePath, absPath);
    });
    win.watcher.on('error', () => { /* ignore watcher errors */ });
  } catch {
    // Recursive fs.watch unavailable on some platforms; explicit watcher notifications still work.
  }

  activeCommandWindows.set(params.toolCallId, win);
}

/**
 * Closes a command capture window and attributes all captured modified files
 * (skipping git-ignored files) to the command's tool call.
 */
export async function endCommandCapture(
  toolCallId: string,
  extraModifiedPaths?: readonly string[],
): Promise<void> {
  const win = activeCommandWindows.get(toolCallId);
  if (!win) return;

  if (extraModifiedPaths) {
    for (const p of extraModifiedPaths) {
      recordObservedPathInCommandWindows(win.workspacePath, p);
    }
  }

  // Brief settle delay so OS fs.watch events emitted right before command exit are flushed.
  await new Promise(resolve => setTimeout(resolve, 40));

  try { win.watcher?.close(); } catch { /* ignore */ }
  activeCommandWindows.delete(toolCallId);

  const store = getAttributionStore(win.workspacePath, win.cacheRoot);

  for (const [relPosix, entry] of win.capturedFiles.entries()) {
    if (await isGitIgnored(win.workspacePath, relPosix)) continue;
    const absPath = path.resolve(win.workspacePath, relPosix);
    const after = readTextSafe(absPath);
    if (after === null) continue;

    let before = entry.before;
    if (before === '\x01LAZY_HEAD') {
      const head = await store.readHeadFile(relPosix);
      before = head.content ?? '';
    }
    if (before === after) continue;

    await store.recordWrite({
      filePath: absPath,
      before,
      after,
      writer: {
        ...win.writer,
        ...(entry.ambiguous ? { ambiguous: true, ambiguousWith: entry.ambiguousWith } : {}),
      },
    });
  }
}

/**
 * Hook for the workspace file watcher in `routes/files.ts`:
 * - Feeds active command capture windows.
 * - Triggers HEAD-move reconciliation when `.git/HEAD` or `.git/refs/*` changes.
 */
export function onWorkspaceFileChanged(workspacePath: string, absPath: string, cacheRoot?: string): void {
  const rel = path.relative(workspacePath, absPath).split(path.sep).join('/');
  if (rel === '.git/HEAD' || rel.startsWith('.git/refs/')) {
    void getAttributionStore(workspacePath, cacheRoot).reconcileHeadMove().catch(() => {});
    return;
  }
  recordObservedPathInCommandWindows(workspacePath, absPath);
}

export function clearAllObservers(): void {
  for (const pending of pendingCliWrites.values()) {
    clearTimeout(pending.timer);
  }
  pendingCliWrites.clear();
  for (const win of activeCommandWindows.values()) {
    try { win.watcher?.close(); } catch { /* ignore */ }
  }
  activeCommandWindows.clear();
}

