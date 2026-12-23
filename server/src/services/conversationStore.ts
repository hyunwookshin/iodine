import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { type ChatMessage, isValidAttachmentList } from './chatAttachments';

export type SubagentRuntimeKind = 'local' | 'claude-code' | 'antigravity' | 'ssh' | 'docker';
export type SubagentStatus = 'running' | 'idle' | 'completed' | 'error' | 'aborted';

export interface SubagentForkContext {
  task: string;
  relevantFiles?: string[];
  context?: string;
}

export type SubagentSophistication = 'basic' | 'standard' | 'advanced';

/**
 * A role a parent can wrap a subagent in. The parent only sees `title` and `description`;
 * `instruction` goes into the subagent's own prompt. A copy is stored on the subagent's
 * record so resurrection uses the role it was forked with.
 */
export interface SubagentRole {
  id: string;
  title: string;
  description: string;
  instruction: string;
  sophistication: SubagentSophistication;
  /** Read-only roles get the level-2 tool limits (no file edits or git writes) on every runtime. */
  readOnly: boolean;
}

export const SUBAGENT_SOPHISTICATIONS: readonly SubagentSophistication[] = ['basic', 'standard', 'advanced'];
export const MAX_ROLE_TITLE_LENGTH = 60;
export const MAX_ROLE_DESCRIPTION_LENGTH = 400;
export const MAX_ROLE_INSTRUCTION_LENGTH = 8000;
const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Returns a trimmed copy of a well-formed role, or undefined. Empty title or instruction is rejected. */
export function parseSubagentRole(value: unknown): SubagentRole | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || !ROLE_ID_PATTERN.test(v.id)) return undefined;
  if (typeof v.title !== 'string' || typeof v.description !== 'string' || typeof v.instruction !== 'string') return undefined;
  const title = v.title.trim();
  const description = v.description.trim();
  const instruction = v.instruction.trim();
  if (!title || !instruction) return undefined;
  if (title.length > MAX_ROLE_TITLE_LENGTH
    || description.length > MAX_ROLE_DESCRIPTION_LENGTH
    || instruction.length > MAX_ROLE_INSTRUCTION_LENGTH) return undefined;
  if (typeof v.sophistication !== 'string' || !SUBAGENT_SOPHISTICATIONS.includes(v.sophistication as SubagentSophistication)) return undefined;
  if (typeof v.readOnly !== 'boolean') return undefined;
  return { id: v.id, title, description, instruction, sophistication: v.sophistication as SubagentSophistication, readOnly: v.readOnly };
}

export interface SubagentTaskUpdate {
  tool: 'set_plan_step' | 'append_plan_note';
  step?: number;
  checked?: boolean;
  note?: string;
  signature: string;
  timestamp: number;
}

export interface ConversationRecord {
  id: string;
  timestamp: number;
  history: ChatMessage[];
  uiMessages: unknown[];
  summary?: string;
  /** Optional Lucide kebab-case icon name chosen alongside the summary. */
  icon?: string;
  /** Optional subagent metadata — omitted for root/legacy conversations. */
  parentId?: string;
  rootId?: string;
  depth?: number;
  runtime?: SubagentRuntimeKind;
  provider?: string;
  model?: string;
  status?: SubagentStatus;
  forkContext?: SubagentForkContext;
  /** Role the subagent was forked with, copied at fork time. */
  role?: SubagentRole;
  /** ID of the parent's `fork_subagent` tool call, so the parent's chat can link to this subagent while it runs. */
  forkToolCallId?: string;
  taskUpdates?: SubagentTaskUpdate[];
  /** Claude Code CLI session ID for headless resume (`claude --resume <id>`). */
  claudeSessionId?: string;
  /** Last synced mtime (ms) of the external Claude Code JSONL transcript. */
  claudeSyncedAt?: number;
  /** Antigravity CLI conversation ID for headless resume (`agy --conversation <id>`). */
  antigravityConversationId?: string;
  /** Last synced mtime (ms) of the external Antigravity transcript.jsonl. */
  antigravitySyncedAt?: number;
}

export const MAX_ID_LENGTH = 128;
export const MAX_CONVERSATIONS_SHOWN = 6;
export const MAX_MESSAGES = 10_000;
export const MAX_CONTENT_LENGTH = 1_000_000;
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const RUNTIMES = new Set<string>(['local', 'claude-code', 'antigravity', 'ssh', 'docker']);
const STATUSES = new Set<string>(['running', 'idle', 'completed', 'error', 'aborted']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isValidId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && ID_PATTERN.test(value);
}

export function isValidHistory(value: unknown): value is ConversationRecord['history'] {
  return Array.isArray(value)
    && value.length <= MAX_MESSAGES
    && value.every(message => isObject(message)
      && (message.role === 'user' || message.role === 'assistant')
      && typeof message.content === 'string'
      && message.content.length <= MAX_CONTENT_LENGTH
      && isValidAttachmentList(message.attachments));
}

function isValidUiBlock(value: unknown): boolean {
  if (!isObject(value) || typeof value.type !== 'string') return false;
  if (value.type === 'text' || value.type === 'thought') {
    return typeof value.content === 'string' && value.content.length <= MAX_CONTENT_LENGTH;
  }
  if (value.type === 'collapsible') {
    return typeof value.title === 'string'
      && typeof value.content === 'string'
      && value.content.length <= MAX_CONTENT_LENGTH;
  }
  if (value.type === 'acknowledge') {
    return value.status === 'pending' || value.status === 'done' || value.status === 'dismissed';
  }
  if (value.type === 'tool') {
    return typeof value.id === 'string'
      && typeof value.name === 'string'
      && isObject(value.input)
      && typeof value.pending === 'boolean';
  }
  if (value.type === 'command-approval') {
    return typeof value.id === 'string'
      && typeof value.command === 'string'
      && typeof value.reason === 'string'
      && (typeof value.cwd === 'string' || value.cwd === null)
      && typeof value.longRunning === 'boolean'
      && (value.status === 'pending' || value.status === 'approved' || value.status === 'rejected')
      && typeof value.output === 'string'
      && value.output.length <= MAX_CONTENT_LENGTH;
  }
  if (value.type === 'web-approval') {
    return typeof value.id === 'string'
      && typeof value.url === 'string'
      && (value.status === 'pending' || value.status === 'approved' || value.status === 'rejected');
  }
  if (value.type === 'web-source') {
    return typeof value.url === 'string'
      && typeof value.toolCallId === 'string';
  }
  return false;
}

function isValidUiMessage(value: unknown): boolean {
  if (!isObject(value) || (value.role !== 'user' && value.role !== 'assistant')) return false;
  if (typeof value.id !== 'string' || typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) return false;
  if (value.role === 'user') return typeof value.content === 'string' && isValidAttachmentList(value.attachments);
  return Array.isArray(value.blocks) && value.blocks.every(isValidUiBlock) && typeof value.isStreaming === 'boolean';
}

export function isValidUiMessages(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length <= MAX_MESSAGES && value.every(isValidUiMessage);
}

function parseForkContext(value: unknown): SubagentForkContext | undefined {
  if (!isObject(value) || typeof value.task !== 'string' || value.task.length > MAX_CONTENT_LENGTH) return undefined;
  const relevantFiles = Array.isArray(value.relevantFiles)
    ? value.relevantFiles.filter((f): f is string => typeof f === 'string' && f.length <= 1024).slice(0, 200)
    : undefined;
  const context = typeof value.context === 'string' && value.context.length <= MAX_CONTENT_LENGTH
    ? value.context
    : undefined;
  return {
    task: value.task,
    ...(relevantFiles?.length ? { relevantFiles } : {}),
    ...(context ? { context } : {}),
  };
}

function parseTaskUpdates(value: unknown): SubagentTaskUpdate[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: SubagentTaskUpdate[] = [];
  for (const item of value.slice(0, 500)) {
    if (!isObject(item)) continue;
    if (item.tool !== 'set_plan_step' && item.tool !== 'append_plan_note') continue;
    if (typeof item.signature !== 'string' || typeof item.timestamp !== 'number' || !Number.isFinite(item.timestamp)) continue;
    parsed.push({
      tool: item.tool,
      ...(typeof item.step === 'number' && Number.isSafeInteger(item.step) ? { step: item.step } : {}),
      ...(typeof item.checked === 'boolean' ? { checked: item.checked } : {}),
      ...(typeof item.note === 'string' ? { note: item.note.slice(0, 4000) } : {}),
      signature: item.signature.slice(0, 300),
      timestamp: item.timestamp,
    });
  }
  return parsed.length ? parsed : undefined;
}

export function parseConversationRecord(value: unknown): ConversationRecord | null {
  if (!isObject(value)
    || !isValidId(value.id)
    || typeof value.timestamp !== 'number'
    || !Number.isFinite(value.timestamp)
    || !isValidHistory(value.history)
    || !isValidUiMessages(value.uiMessages)) {
    return null;
  }

  const record: ConversationRecord = {
    id: value.id,
    timestamp: value.timestamp,
    history: value.history,
    uiMessages: value.uiMessages,
  };

  if (typeof value.summary === 'string' && value.summary.length <= 500) {
    record.summary = value.summary;
  }
  if (typeof value.icon === 'string' && value.icon.length > 0 && value.icon.length <= 64) {
    record.icon = value.icon;
  }
  if (isValidId(value.parentId)) {
    record.parentId = value.parentId;
  }
  if (isValidId(value.rootId)) {
    record.rootId = value.rootId;
  }
  if (typeof value.depth === 'number' && Number.isInteger(value.depth) && value.depth >= 0 && value.depth <= 20) {
    record.depth = value.depth;
  }
  if (typeof value.runtime === 'string' && RUNTIMES.has(value.runtime)) {
    record.runtime = value.runtime as SubagentRuntimeKind;
  }
  if (typeof value.provider === 'string' && value.provider.length > 0 && value.provider.length <= 64) {
    record.provider = value.provider;
  }
  if (typeof value.model === 'string' && value.model.length > 0 && value.model.length <= 128) {
    record.model = value.model;
  }
  if (typeof value.status === 'string' && STATUSES.has(value.status)) {
    record.status = value.status as SubagentStatus;
  }
  const forkContext = parseForkContext(value.forkContext);
  if (forkContext) record.forkContext = forkContext;
  const role = parseSubagentRole(value.role);
  if (role) record.role = role;
  if (isValidId(value.forkToolCallId)) record.forkToolCallId = value.forkToolCallId;
  const taskUpdates = parseTaskUpdates(value.taskUpdates);
  if (taskUpdates) record.taskUpdates = taskUpdates;
  if (isValidId(value.claudeSessionId)) {
    record.claudeSessionId = value.claudeSessionId;
  }
  if (typeof value.claudeSyncedAt === 'number' && Number.isFinite(value.claudeSyncedAt) && value.claudeSyncedAt >= 0) {
    record.claudeSyncedAt = value.claudeSyncedAt;
  }
  if (isValidId(value.antigravityConversationId)) {
    record.antigravityConversationId = value.antigravityConversationId;
  }
  if (typeof value.antigravitySyncedAt === 'number' && Number.isFinite(value.antigravitySyncedAt) && value.antigravitySyncedAt >= 0) {
    record.antigravitySyncedAt = value.antigravitySyncedAt;
  }

  return record;
}

export function conversationsDir(workspacePath: string, cacheRoot = path.join(os.homedir(), '.iodine')): string {
  const hash = crypto.createHash('md5').update(workspacePath).digest('hex');
  return path.join(cacheRoot, hash, 'conversations');
}

export function readAllConversations(workspacePath: string, cacheRoot?: string): ConversationRecord[] {
  const dir = conversationsDir(workspacePath, cacheRoot);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter(file => file.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: ConversationRecord[] = [];
  for (const file of files) {
    try {
      const record = parseConversationRecord(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')));
      if (record) records.push(record);
    } catch {
      // Ignore malformed or concurrently deleted files.
    }
  }
  return records;
}

/**
 * Returns the most recent root conversations (up to MAX_CONVERSATIONS_SHOWN)
 * along with all their descendant subagent conversations.
 * Older root files without parentId/rootId load unchanged.
 */
export function listConversations(workspacePath: string, cacheRoot?: string): ConversationRecord[] {
  const all = readAllConversations(workspacePath, cacheRoot);
  const roots = all.filter(r => !r.parentId);
  roots.sort((a, b) => b.timestamp - a.timestamp);
  const visibleRoots = roots.slice(0, MAX_CONVERSATIONS_SHOWN);
  const visibleRootIds = new Set(visibleRoots.map(r => r.id));

  // Build parent lookup so descendants are discovered even if rootId wasn't stored.
  const byId = new Map(all.map(r => [r.id, r]));
  const belongsToVisibleRoot = (record: ConversationRecord): boolean => {
    if (record.rootId && visibleRootIds.has(record.rootId)) return true;
    const seen = new Set<string>([record.id]);
    let cursor = record.parentId;
    while (cursor && !seen.has(cursor)) {
      if (visibleRootIds.has(cursor)) return true;
      seen.add(cursor);
      cursor = byId.get(cursor)?.parentId;
    }
    return false;
  };

  const descendants = all
    .filter(r => Boolean(r.parentId) && belongsToVisibleRoot(r))
    .sort((a, b) => a.timestamp - b.timestamp);

  return [...visibleRoots, ...descendants];
}

export function readConversation(workspacePath: string, id: string, cacheRoot?: string): ConversationRecord | null {
  if (!isValidId(id)) return null;
  const file = path.join(conversationsDir(workspacePath, cacheRoot), `${id}.json`);
  try {
    return parseConversationRecord(JSON.parse(fs.readFileSync(file, 'utf-8')));
  } catch {
    return null;
  }
}

export function saveConversationRecord(workspacePath: string, record: ConversationRecord, cacheRoot?: string): void {
  const dir = conversationsDir(workspacePath, cacheRoot);
  const target = path.join(dir, `${record.id}.json`);
  const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(record, null, 2), 'utf-8');
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* best effort cleanup */ }
    throw error;
  }
}

/** Deletes a conversation and all of its subagent descendants. */
export function deleteConversationWithDescendants(workspacePath: string, id: string, cacheRoot?: string): void {
  if (!isValidId(id)) return;
  const dir = conversationsDir(workspacePath, cacheRoot);
  let all: ConversationRecord[] = [];
  try {
    all = readAllConversations(workspacePath, cacheRoot);
  } catch {
    // Still attempt to unlink the direct target below.
  }

  const toDelete = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const record of all) {
      if (toDelete.has(record.id)) continue;
      if ((record.parentId && toDelete.has(record.parentId)) || (record.rootId && toDelete.has(record.rootId))) {
        toDelete.add(record.id);
        grew = true;
      }
    }
  }

  for (const targetId of toDelete) {
    const file = path.join(dir, `${targetId}.json`);
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export function clearAllConversationsInWorkspace(workspacePath: string, cacheRoot?: string): void {
  const dir = conversationsDir(workspacePath, cacheRoot);
  try {
    const files = fs.readdirSync(dir).filter(file => file.endsWith('.json'));
    for (const file of files) fs.unlinkSync(path.join(dir, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

