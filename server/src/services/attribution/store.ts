import crypto from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { withFileLock } from '../fileLocks';
import {
  applyEdit,
  createInitialRecord,
  isRecordClean,
  normalizeLineEndings,
  resetToBase,
  sha1Content,
} from './apply';
import type {
  AttributionRecord,
  AttributionWriterContext,
  EditEvent,
  WorkingDiffWriter,
  WriterId,
} from './types';

export const MAX_TRACKED_BYTES = 1024 * 1024; // 1 MB
const COMPACT_INTERVAL = 500;
const UNREFERENCED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_CONTENT_CACHE_ENTRIES = 128;

interface AttributionIndex {
  headCommit: string;
  /** Workspace-relative POSIX path -> record filename under records/. */
  files: Record<string, string>;
}

export interface RecordWriteParams {
  /** Absolute or workspace-relative file path. */
  filePath: string;
  /** Content of the file immediately before the write ('' if newly created). */
  before: string;
  /** Content of the file immediately after the write ('' if deleted). */
  after: string;
  /** Optional explicit WriterId ('user', 'external', or 'edit:<id>'). Derived from event if omitted. */
  writerId?: WriterId;
  /** Metadata describing the writer/tool call. */
  writer?: AttributionWriterContext;
  /** Optional override for HEAD content (used in tests or when caller already read HEAD). */
  headContentOverride?: string | null;
  headHashOverride?: string;
}

function md5(text: string): string {
  return crypto.createHash('md5').update(text).digest('hex');
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function toPosixRelPath(workspacePath: string, filePath: string): string | null {
  const abs = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(workspacePath, filePath);
  const rel = path.relative(workspacePath, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function globPatternToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\x00')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\x00/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function isBlockedByNoAgentAccess(workspacePath: string, relPosix: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(workspacePath, '.NO_AGENT_ACCESS'), 'utf-8');
    const patterns = raw
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
      .map(globPatternToRegex);
    return patterns.some(re => re.test(relPosix));
  } catch {
    return false;
  }
}

function runGit(workspacePath: string, args: string[], timeoutMs = 10_000): Promise<string | null> {
  return new Promise(resolve => {
    execFile(
      'git',
      args,
      { cwd: workspacePath, maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout ?? ''));
      },
    );
  });
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf-8');
  fs.renameSync(tmp, filePath);
}

function isBinaryOrTooLarge(text: string): boolean {
  if (text.includes('\0')) return true;
  return Buffer.byteLength(text, 'utf-8') > MAX_TRACKED_BYTES;
}

export class AttributionStore {
  readonly baseDir: string;
  readonly recordsDir: string;
  readonly editsLogPath: string;
  readonly indexPath: string;

  private index: AttributionIndex;
  private readonly eventsById = new Map<string, EditEvent>();
  /** In-memory content cache for reconciling mid-session external edits cleanly. */
  private readonly lastContent = new Map<string, string>();
  private appendsSinceCompact = 0;

  constructor(
    readonly workspacePath: string,
    cacheRoot = path.join(os.homedir(), '.iodine'),
  ) {
    this.baseDir = path.join(cacheRoot, md5(path.resolve(workspacePath)), 'attribution');
    this.recordsDir = path.join(this.baseDir, 'records');
    this.editsLogPath = path.join(this.baseDir, 'edits.jsonl');
    this.indexPath = path.join(this.baseDir, 'index.json');
    this.index = this.loadIndex();
    this.loadEditLog();
    this.compactEditLog();
  }

  private recordFileName(relPosix: string): string {
    return `${sha1(relPosix)}.json`;
  }

  private recordFilePath(relPosix: string): string {
    return path.join(this.recordsDir, this.recordFileName(relPosix));
  }

  private loadIndex(): AttributionIndex {
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexPath, 'utf-8')) as Partial<AttributionIndex>;
      return {
        headCommit: typeof raw.headCommit === 'string' ? raw.headCommit : '',
        files: raw.files && typeof raw.files === 'object' ? { ...raw.files } : {},
      };
    } catch {
      return { headCommit: '', files: {} };
    }
  }

  private saveIndex(): void {
    try {
      writeJsonAtomic(this.indexPath, this.index);
    } catch {
      // Best-effort index persistence.
    }
  }

  private loadEditLog(): void {
    this.eventsById.clear();
    let raw: string;
    try {
      raw = fs.readFileSync(this.editsLogPath, 'utf-8');
    } catch {
      return;
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const evt = JSON.parse(trimmed) as EditEvent;
        if (evt && typeof evt.editId === 'string') {
          this.eventsById.set(evt.editId, evt);
        }
      } catch {
        // Ignore malformed trailing line after crash.
      }
    }
  }

  private appendEditEvent(event: EditEvent): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    fs.appendFileSync(this.editsLogPath, `${JSON.stringify(event)}\n`, 'utf-8');
    this.eventsById.set(event.editId, event);
    this.appendsSinceCompact += 1;
    if (this.appendsSinceCompact >= COMPACT_INTERVAL) {
      this.compactEditLog();
    }
  }

  private loadRecordSync(relPosix: string): AttributionRecord | null {
    try {
      const raw = fs.readFileSync(this.recordFilePath(relPosix), 'utf-8');
      const parsed = JSON.parse(raw) as AttributionRecord;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.lines) || !Array.isArray(parsed.tombstones)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private saveRecordSync(relPosix: string, record: AttributionRecord): void {
    writeJsonAtomic(this.recordFilePath(relPosix), record);
    this.index.files[relPosix] = this.recordFileName(relPosix);
    this.saveIndex();
  }

  private deleteRecordSync(relPosix: string): void {
    try {
      fs.rmSync(this.recordFilePath(relPosix), { force: true });
    } catch {
      // ignore
    }
    if (relPosix in this.index.files) {
      delete this.index.files[relPosix];
      this.saveIndex();
    }
    this.lastContent.delete(relPosix);
  }

  private cacheLastContent(relPosix: string, content: string): void {
    if (this.lastContent.has(relPosix)) {
      this.lastContent.delete(relPosix);
    } else if (this.lastContent.size >= MAX_CONTENT_CACHE_ENTRIES) {
      const oldest = this.lastContent.keys().next().value;
      if (oldest !== undefined) this.lastContent.delete(oldest);
    }
    this.lastContent.set(relPosix, normalizeLineEndings(content));
  }

  getLastKnownContent(relPosix: string): string | undefined {
    return this.lastContent.get(relPosix);
  }

  hasRecord(relPosix: string): boolean {
    return relPosix in this.index.files || fs.existsSync(this.recordFilePath(relPosix));
  }

  async readHeadFile(relPosix: string): Promise<{ content: string | null; hash: string }> {
    const content = await runGit(this.workspacePath, ['show', `HEAD:./${relPosix}`]);
    if (content === null) {
      return { content: null, hash: '' };
    }
    return { content, hash: sha1Content(content) };
  }

  async getHeadCommit(): Promise<string> {
    const out = await runGit(this.workspacePath, ['rev-parse', '--verify', 'HEAD']);
    return out ? out.trim() : '';
  }

  /**
   * Reconciles a pre-existing record against `currentContent` when `record.contentHash`
   * no longer matches `currentContent` (an unobserved external edit occurred).
   */
  private reconcileExternalGap(
    relPosix: string,
    existing: AttributionRecord | null,
    currentContent: string,
    headContent: string | null,
    headHash: string,
  ): AttributionRecord {
    const currentHash = sha1Content(currentContent);
    if (!existing) {
      return createInitialRecord(relPosix, headContent, headHash, currentContent);
    }
    if (existing.contentHash === currentHash) {
      return existing;
    }

    const prevContent = this.lastContent.get(relPosix);
    if (prevContent !== undefined && sha1Content(prevContent) === existing.contentHash) {
      const { record } = applyEdit(existing, prevContent, currentContent, 'external', {
        headContent,
        headHash,
      });
      return record;
    }

    // No in-memory snapshot (e.g. after server restart): rebuild against HEAD as external.
    return createInitialRecord(relPosix, headContent, headHash, currentContent);
  }

  /**
   * Single capture entry point for every writer (parent agent, local subagent, user save,
   * revert, Claude Code, Antigravity, terminal commands, and external reconciliation).
   */
  async recordWrite(params: RecordWriteParams): Promise<AttributionRecord | null> {
    const relPosix = toPosixRelPath(this.workspacePath, params.filePath);
    if (!relPosix) return null;
    if (isBinaryOrTooLarge(params.before) || isBinaryOrTooLarge(params.after)) return null;
    if (isBlockedByNoAgentAccess(this.workspacePath, relPosix)) return null;

    const absPath = path.resolve(this.workspacePath, relPosix);

    return withFileLock(absPath, async () => {
      const head = params.headContentOverride !== undefined
        ? {
            content: params.headContentOverride,
            hash: params.headHashOverride ?? (params.headContentOverride !== null ? sha1Content(params.headContentOverride) : ''),
          }
        : await this.readHeadFile(relPosix);

      const existing = this.loadRecordSync(relPosix);
      const baseRecord = this.reconcileExternalGap(relPosix, existing, params.before, head.content, head.hash);

      const ctx = params.writer;
      const kind = ctx?.kind ?? (params.writerId === 'user' ? 'user' : params.writerId === 'external' ? 'external' : 'tool');
      const editId = ctx?.toolCallId?.trim() || crypto.randomUUID();
      const writerId: WriterId = params.writerId
        ?? (kind === 'user' ? 'user' : kind === 'external' ? 'external' : `edit:${editId}`);

      const { record: nextRecord, linesAdded, linesRemoved } = applyEdit(
        baseRecord,
        params.before,
        params.after,
        writerId,
        {
          headContent: head.content,
          headHash: head.hash,
          ambiguous: ctx?.ambiguous,
        },
      );

      // Edit log first: append EditEvent before rewriting the record so records never dangle.
      if (writerId.startsWith('edit:') && (linesAdded > 0 || linesRemoved > 0)) {
        const event: EditEvent = {
          editId: writerId.slice('edit:'.length),
          kind,
          path: relPosix,
          ...(ctx?.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
          ...(ctx?.toolName ? { toolName: ctx.toolName } : {}),
          ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}),
          ...(ctx?.rootConversationId ? { rootConversationId: ctx.rootConversationId } : {}),
          ...(ctx?.agentLabel ? { agentLabel: ctx.agentLabel } : {}),
          ...(ctx?.roleId ? { roleId: ctx.roleId } : {}),
          ...(ctx?.runtime ? { runtime: ctx.runtime } : {}),
          ...(ctx?.ambiguous ? { ambiguous: true } : {}),
          ...(ctx?.ambiguousWith ? { ambiguousWith: ctx.ambiguousWith } : {}),
          linesAdded,
          linesRemoved,
          at: Date.now(),
        };
        this.appendEditEvent(event);
      }

      // Update headCommit in index if unset.
      if (!this.index.headCommit) {
        const commit = await this.getHeadCommit();
        if (commit) this.index.headCommit = commit;
      }

      if (isRecordClean(nextRecord)) {
        this.deleteRecordSync(relPosix);
        return null;
      }

      this.saveRecordSync(relPosix, nextRecord);
      this.cacheLastContent(relPosix, params.after);
      return nextRecord;
    });
  }

  /**
   * Returns the up-to-date AttributionRecord for a file at `currentContent`.
   * If disk content drifted from the stored hash (unobserved external edit), books the
   * difference as `external` first before returning.
   */
  async attributionFor(
    relPosix: string,
    currentContent: string,
    headContentOverride?: string | null,
  ): Promise<AttributionRecord | null> {
    if (isBinaryOrTooLarge(currentContent)) return null;
    if (isBlockedByNoAgentAccess(this.workspacePath, relPosix)) return null;

    const absPath = path.resolve(this.workspacePath, relPosix);
    return withFileLock(absPath, async () => {
      const head = headContentOverride !== undefined
        ? { content: headContentOverride, hash: headContentOverride !== null ? sha1Content(headContentOverride) : '' }
        : await this.readHeadFile(relPosix);

      const existing = this.loadRecordSync(relPosix);
      const currentHash = sha1Content(currentContent);

      if (!existing) {
        const initial = createInitialRecord(relPosix, head.content, head.hash, currentContent);
        if (isRecordClean(initial)) return null;
        return initial;
      }

      if (existing.contentHash === currentHash) {
        this.cacheLastContent(relPosix, currentContent);
        return existing;
      }

      const reconciled = this.reconcileExternalGap(relPosix, existing, currentContent, head.content, head.hash);
      if (isRecordClean(reconciled)) {
        this.deleteRecordSync(relPosix);
        return null;
      }
      this.saveRecordSync(relPosix, reconciled);
      this.cacheLastContent(relPosix, currentContent);
      return reconciled;
    });
  }

  /** Moves a file's attribution record when git detects a rename (`-M`). */
  async handleRename(oldRelPosix: string, newRelPosix: string): Promise<void> {
    if (!oldRelPosix || !newRelPosix || oldRelPosix === newRelPosix) return;
    if (!this.hasRecord(oldRelPosix) || this.hasRecord(newRelPosix)) return;

    const absNew = path.resolve(this.workspacePath, newRelPosix);
    await withFileLock(absNew, async () => {
      const oldRec = this.loadRecordSync(oldRelPosix);
      if (!oldRec) return;
      const moved: AttributionRecord = { ...oldRec, path: newRelPosix, updatedAt: Date.now() };
      const cached = this.lastContent.get(oldRelPosix);
      this.saveRecordSync(newRelPosix, moved);
      if (cached !== undefined) this.cacheLastContent(newRelPosix, cached);
      this.deleteRecordSync(oldRelPosix);
    });
  }

  /**
   * Detects when git HEAD moved (commit, checkout, rebase, pull) and rebases all stored
   * records against the new HEAD: files matching HEAD are pruned; partially committed files
   * reset their committed lines to `base` while keeping attribution on uncommitted lines.
   */
  async reconcileHeadMove(): Promise<boolean> {
    const currentHead = await this.getHeadCommit();
    if (!currentHead) return false;
    if (!this.index.headCommit) {
      this.index.headCommit = currentHead;
      if (Object.keys(this.index.files).length > 0) this.saveIndex();
      return false;
    }
    if (this.index.headCommit === currentHead) return false;

    const trackedPaths = Object.keys(this.index.files);
    for (const relPosix of trackedPaths) {
      const absPath = path.resolve(this.workspacePath, relPosix);
      await withFileLock(absPath, async () => {
        const record = this.loadRecordSync(relPosix);
        if (!record) {
          this.deleteRecordSync(relPosix);
          return;
        }
        const head = await this.readHeadFile(relPosix);
        let diskContent: string | null = null;
        try {
          const buf = fs.readFileSync(absPath);
          if (!buf.includes(0) && buf.byteLength <= MAX_TRACKED_BYTES) {
            diskContent = buf.toString('utf-8');
          }
        } catch {
          diskContent = null;
        }

        // Both absent or disk matches new HEAD -> committed/cleaned, delete record.
        if (diskContent === null && head.content === null) {
          this.deleteRecordSync(relPosix);
          return;
        }
        if (diskContent !== null && head.content !== null && sha1Content(diskContent) === head.hash) {
          this.deleteRecordSync(relPosix);
          return;
        }

        const effectiveContent = diskContent ?? '';
        const reconciled = this.reconcileExternalGap(relPosix, record, effectiveContent, head.content, head.hash);
        const rebased = resetToBase(reconciled, effectiveContent, head.content, head.hash);
        if (isRecordClean(rebased)) {
          this.deleteRecordSync(relPosix);
        } else {
          this.saveRecordSync(relPosix, rebased);
          if (diskContent !== null) this.cacheLastContent(relPosix, diskContent);
        }
      });
    }

    this.index.headCommit = currentHead;
    this.saveIndex();
    this.compactEditLog();
    return true;
  }

  /**
   * Rewrites edits.jsonl keeping only events still referenced by an active record
   * (line, over, or tombstone) OR newer than 7 days.
   */
  compactEditLog(now = Date.now()): void {
    this.appendsSinceCompact = 0;
    if (this.eventsById.size === 0) return;

    const referenced = new Set<string>();
    for (const relPosix of Object.keys(this.index.files)) {
      const rec = this.loadRecordSync(relPosix);
      if (!rec) continue;
      for (const line of rec.lines) {
        if (line.writer.startsWith('edit:')) referenced.add(line.writer.slice('edit:'.length));
        if (line.over) {
          for (const prev of line.over) {
            if (prev.startsWith('edit:')) referenced.add(prev.slice('edit:'.length));
          }
        }
      }
      for (const t of rec.tombstones) {
        if (t.writer.startsWith('edit:')) referenced.add(t.writer.slice('edit:'.length));
      }
    }

    const kept: EditEvent[] = [];
    for (const [id, evt] of this.eventsById.entries()) {
      if (referenced.has(id) || now - evt.at <= UNREFERENCED_RETENTION_MS) {
        kept.push(evt);
      } else {
        this.eventsById.delete(id);
      }
    }

    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      const tmp = `${this.editsLogPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      const body = kept.map(e => JSON.stringify(e)).join('\n') + (kept.length > 0 ? '\n' : '');
      fs.writeFileSync(tmp, body, 'utf-8');
      fs.renameSync(tmp, this.editsLogPath);
    } catch {
      // Best-effort compaction.
    }
  }

  resolveWriter(writerId: WriterId): WorkingDiffWriter {
    if (writerId === 'base') return { kind: 'base', label: 'Base' };
    if (writerId === 'user') return { kind: 'user', label: 'You' };
    if (writerId === 'external') return { kind: 'external', label: 'External' };

    const editId = writerId.slice('edit:'.length);
    const evt = this.eventsById.get(editId);
    if (!evt) {
      return { kind: 'external', label: 'External' };
    }
    return {
      kind: evt.kind,
      label: evt.agentLabel || (evt.kind === 'user' ? 'You' : evt.kind === 'external' ? 'External' : 'Agent'),
      ...(evt.toolName ? { toolName: evt.toolName } : {}),
      ...(evt.toolCallId ? { toolCallId: evt.toolCallId } : {}),
      ...(evt.conversationId ? { conversationId: evt.conversationId } : {}),
      ...(evt.rootConversationId ? { rootConversationId: evt.rootConversationId } : {}),
      ...(evt.roleId ? { roleId: evt.roleId } : {}),
      ...(evt.runtime ? { runtime: evt.runtime } : {}),
      ...(evt.ambiguous ? { ambiguous: true } : {}),
      ...(evt.ambiguousWith ? { ambiguousWith: evt.ambiguousWith } : {}),
      at: evt.at,
    };
  }

  getEvent(editId: string): EditEvent | undefined {
    return this.eventsById.get(editId);
  }
}

const storeCache = new Map<string, AttributionStore>();

export function getAttributionStore(workspacePath: string, cacheRoot?: string): AttributionStore {
  const key = `${path.resolve(workspacePath)}::${cacheRoot ?? ''}`;
  let store = storeCache.get(key);
  if (!store) {
    store = new AttributionStore(workspacePath, cacheRoot);
    storeCache.set(key, store);
  }
  return store;
}

export function clearAttributionStores(): void {
  storeCache.clear();
}

