import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ChatMessage } from '../../chatAttachments';
import {
  type ConversationRecord,
  isValidId,
  saveConversationRecord,
} from '../../conversationStore';
import { redactSecrets } from '../../redactSecrets';

export type ClaudeUiBlock =
  | { type: 'text'; content: string }
  | { type: 'thought'; content: string }
  | { type: 'tool'; id: string; name: string; input: Record<string, unknown>; result?: string; error?: boolean; pending: boolean };

export type ClaudeUiMessage =
  | { id: string; role: 'user'; content: string; timestamp: number }
  | { id: string; role: 'assistant'; blocks: ClaudeUiBlock[]; isStreaming: boolean; timestamp: number };

export interface ParsedClaudeTranscript {
  history: ChatMessage[];
  uiMessages: ClaudeUiMessage[];
  latestTimestamp: number | null;
}

/**
 * Matches Claude Code's project directory naming under `~/.claude/projects/`:
 * non-alphanumeric characters (path separators, dots, spaces, colons) map to `-`.
 */
export function encodeClaudeProjectDir(workspacePath: string): string {
  return workspacePath.replace(/[^A-Za-z0-9-]/g, '-');
}

export function defaultClaudeProjectsDir(): string {
  return path.join(os.homedir(), '.claude', 'projects');
}

/**
 * Locates `<sessionId>.jsonl` inside `~/.claude/projects/`.
 * Checks the encoded workspace path (and its realpath) first, then scans
 * immediate project subdirectories as a fallback for symlinks or subdirectories.
 */
export function findClaudeSessionJsonl(
  workspacePath: string,
  claudeSessionId: string,
  claudeProjectsDir = defaultClaudeProjectsDir(),
): string | null {
  if (!isValidId(claudeSessionId)) return null;
  const filename = `${claudeSessionId}.jsonl`;

  const candidates = new Set<string>();
  if (workspacePath) {
    candidates.add(encodeClaudeProjectDir(workspacePath));
    try {
      const real = fs.realpathSync(workspacePath);
      if (real !== workspacePath) candidates.add(encodeClaudeProjectDir(real));
    } catch {
      // ignore unresolvable workspace path
    }
  }

  for (const dirName of candidates) {
    const candidate = path.join(claudeProjectsDir, dirName, filename);
    if (fs.existsSync(candidate)) return candidate;
  }

  try {
    const entries = fs.readdirSync(claudeProjectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (candidates.has(entry.name)) continue;
      const candidate = path.join(claudeProjectsDir, entry.name, filename);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // ~/.claude/projects may not exist yet.
  }

  return null;
}

export function extractToolResultPreview(content: unknown): string {
  if (typeof content === 'string') return content.slice(0, 1500);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        parts.push((item as { text: string }).text);
      }
    }
    return parts.join('\n').slice(0, 1500);
  }
  if (content !== null && content !== undefined) {
    try {
      return JSON.stringify(content).slice(0, 1500);
    } catch {
      return String(content).slice(0, 1500);
    }
  }
  return '';
}

function parseTimestamp(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function redactValue(value: unknown, enabled: boolean): unknown {
  if (!enabled) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(item => redactValue(item, true));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, true);
    }
    return out;
  }
  return value;
}

/**
 * Parses a Claude Code session JSONL file into Iodine's `history` and `uiMessages`.
 * Consecutive assistant entries (including tool_use + tool_result cycles) are grouped
 * into one assistant turn per user turn so the UI mirrors Iodine's native subagents.
 * When `redactSecrets` is enabled (default true), masks secrets across text, thinking,
 * tool inputs, and tool results before anything reaches Iodine's UI or parent agent.
 */
export function parseClaudeSessionJsonl(
  rawContent: string,
  options: { redactSecrets?: boolean } = {},
): ParsedClaudeTranscript {
  const shouldRedact = options.redactSecrets !== false;
  const maybeRedact = (text: string): string => (shouldRedact ? redactSecrets(text) : text);

  const lines = rawContent.split(/\r?\n/);
  const uiMessages: ClaudeUiMessage[] = [];
  const history: ChatMessage[] = [];
  let latestTimestamp: number | null = null;
  let msgSeq = 0;

  let currentAssistant: Extract<ClaudeUiMessage, { role: 'assistant' }> | null = null;
  let currentAssistantTextParts: string[] = [];
  const toolBlockById = new Map<string, Extract<ClaudeUiBlock, { type: 'tool' }>>();

  const flushAssistant = () => {
    if (!currentAssistant) return;
    for (const block of currentAssistant.blocks) {
      if (block.type === 'tool') block.pending = false;
    }
    if (currentAssistant.blocks.length > 0) {
      uiMessages.push(currentAssistant);
      const combinedText = currentAssistantTextParts.join('\n\n').trim();
      history.push({
        role: 'assistant',
        content: combinedText || '[Completed tool actions]',
      });
    }
    currentAssistant = null;
    currentAssistantTextParts = [];
  };

  const ensureAssistant = (ts: number, idSeed?: string): Extract<ClaudeUiMessage, { role: 'assistant' }> => {
    if (!currentAssistant) {
      currentAssistant = {
        id: idSeed || `cc-a-${++msgSeq}`,
        role: 'assistant',
        blocks: [],
        isStreaming: false,
        timestamp: ts,
      };
    } else if (ts > currentAssistant.timestamp) {
      currentAssistant.timestamp = ts;
    }
    return currentAssistant;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (entry.isMeta === true || entry.isSidechain === true) continue;

    const entryType = entry.type;
    if (entryType !== 'user' && entryType !== 'assistant') continue;

    const message = entry.message && typeof entry.message === 'object'
      ? (entry.message as Record<string, unknown>)
      : null;
    if (!message) continue;

    const ts = parseTimestamp(entry.timestamp, latestTimestamp ?? Date.now());
    if (latestTimestamp === null || ts > latestTimestamp) latestTimestamp = ts;

    if (entryType === 'user') {
      const content = message.content;
      if (typeof content === 'string') {
        const text = maybeRedact(content.trim());
        if (!text) continue;
        flushAssistant();
        const id = typeof entry.uuid === 'string' ? `cc-u-${entry.uuid}` : `cc-u-${++msgSeq}`;
        uiMessages.push({ id, role: 'user', content: text, timestamp: ts });
        history.push({ role: 'user', content: text });
      } else if (Array.isArray(content)) {
        const userTextParts: string[] = [];
        for (const item of content) {
          if (!item || typeof item !== 'object') continue;
          const block = item as Record<string, unknown>;
          if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            const tb = toolBlockById.get(block.tool_use_id);
            if (tb) {
              tb.result = maybeRedact(extractToolResultPreview(block.content));
              tb.error = Boolean(block.is_error);
              tb.pending = false;
            }
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            userTextParts.push(maybeRedact(block.text.trim()));
          }
        }
        if (userTextParts.length > 0) {
          flushAssistant();
          const text = userTextParts.join('\n\n');
          const id = typeof entry.uuid === 'string' ? `cc-u-${entry.uuid}` : `cc-u-${++msgSeq}`;
          uiMessages.push({ id, role: 'user', content: text, timestamp: ts });
          history.push({ role: 'user', content: text });
        }
      }
      continue;
    }

    if (entryType === 'assistant') {
      const content = message.content;
      const assistant = ensureAssistant(
        ts,
        typeof entry.uuid === 'string' ? `cc-a-${entry.uuid}` : undefined,
      );

      if (typeof content === 'string') {
        const text = maybeRedact(content.trim());
        if (text) {
          assistant.blocks.push({ type: 'text', content: text });
          currentAssistantTextParts.push(text);
        }
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== 'object') continue;
          const block = item as Record<string, unknown>;
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            const thinking = maybeRedact(block.thinking);
            const last = assistant.blocks[assistant.blocks.length - 1];
            if (last?.type === 'thought') last.content += `\n${thinking}`;
            else assistant.blocks.push({ type: 'thought', content: thinking });
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            const text = maybeRedact(block.text);
            const last = assistant.blocks[assistant.blocks.length - 1];
            if (last?.type === 'text' && last.content === text) continue;
            assistant.blocks.push({ type: 'text', content: text });
            currentAssistantTextParts.push(text);
          } else if (block.type === 'tool_use' && typeof block.name === 'string') {
            const toolId = typeof block.id === 'string' ? block.id : `cc-t-${++msgSeq}`;
            if (toolBlockById.has(toolId)) continue;
            const rawInput = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
              ? (block.input as Record<string, unknown>)
              : {};
            const input = redactValue(rawInput, shouldRedact) as Record<string, unknown>;
            const tb: Extract<ClaudeUiBlock, { type: 'tool' }> = {
              type: 'tool',
              id: toolId,
              name: block.name,
              input,
              pending: false,
            };
            toolBlockById.set(toolId, tb);
            assistant.blocks.push(tb);
          }
        }
      }
    }
  }

  flushAssistant();
  return { history, uiMessages, latestTimestamp };
}

/**
 * Syncs external turns from Claude Code's persisted JSONL transcript into an
 * Iodine `ConversationRecord`. Called when loading/listing conversations or
 * hydrating subagents so chats resumed in Claude Code IDE/console appear in Iodine.
 *
 * Pass `isLiveRunning: true` when a live turn is actively running in this server
 * process; otherwise a stale `'running'` status left behind by a hard crash is
 * recovered instead of blocking sync forever.
 */
export function syncClaudeCodeSessionRecord(
  workspacePath: string,
  record: ConversationRecord,
  options: {
    cacheRoot?: string;
    claudeProjectsDir?: string;
    persist?: boolean;
    redactSecrets?: boolean;
    isLiveRunning?: boolean;
  } = {},
): ConversationRecord {
  if (record.runtime !== 'claude-code' || !record.claudeSessionId) return record;
  if (options.isLiveRunning) return record;

  const isStaleRunning = record.status === 'running';
  const jsonlPath = findClaudeSessionJsonl(
    workspacePath,
    record.claudeSessionId,
    options.claudeProjectsDir,
  );
  if (!jsonlPath) {
    if (!isStaleRunning) return record;
    const recovered: ConversationRecord = { ...record, status: 'aborted' };
    if (options.persist !== false && workspacePath) {
      try { saveConversationRecord(workspacePath, recovered, options.cacheRoot); } catch { /* best effort */ }
    }
    return recovered;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(jsonlPath);
  } catch {
    return record;
  }

  const mtimeMs = Math.floor(stat.mtimeMs);
  if (!isStaleRunning && record.claudeSyncedAt !== undefined && mtimeMs <= record.claudeSyncedAt && record.history.length > 0) {
    return record;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(jsonlPath, 'utf-8');
  } catch {
    return record;
  }

  const parsed = parseClaudeSessionJsonl(raw, { redactSecrets: options.redactSecrets });
  if (parsed.uiMessages.length === 0) {
    if (!isStaleRunning) return record;
    const recovered: ConversationRecord = { ...record, status: 'aborted' };
    if (options.persist !== false && workspacePath) {
      try { saveConversationRecord(workspacePath, recovered, options.cacheRoot); } catch { /* best effort */ }
    }
    return recovered;
  }

  const hasNewerFile = record.claudeSyncedAt === undefined || mtimeMs > record.claudeSyncedAt;
  if (!isStaleRunning && !hasNewerFile && parsed.history.length <= record.history.length) {
    return record;
  }

  const lastRole = parsed.history[parsed.history.length - 1]?.role;
  const recoveredStatus = isStaleRunning
    ? (lastRole === 'assistant' ? 'completed' : 'aborted')
    : record.status;

  const updated: ConversationRecord = {
    ...record,
    status: recoveredStatus,
    history: parsed.history,
    uiMessages: parsed.uiMessages,
    timestamp: parsed.latestTimestamp && parsed.latestTimestamp > record.timestamp
      ? parsed.latestTimestamp
      : record.timestamp,
    claudeSyncedAt: mtimeMs,
  };

  if (options.persist !== false && workspacePath) {
    try {
      saveConversationRecord(workspacePath, updated, options.cacheRoot);
    } catch {
      // Best-effort persistence on read-time sync.
    }
  }

  return updated;
}
