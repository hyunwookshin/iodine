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

export type AgyUiBlock =
  | { type: 'text'; content: string }
  | { type: 'thought'; content: string }
  | { type: 'tool'; id: string; name: string; input: Record<string, unknown>; result?: string; error?: boolean; pending: boolean };

export type AgyUiMessage =
  | { id: string; role: 'user'; content: string; timestamp: number }
  | { id: string; role: 'assistant'; blocks: AgyUiBlock[]; isStreaming: boolean; timestamp: number };

export interface ParsedAgyTranscript {
  history: ChatMessage[];
  uiMessages: AgyUiMessage[];
  latestTimestamp: number | null;
}

export function defaultAgyBrainDirs(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.gemini', 'antigravity', 'brain'),
  ];
}

/**
 * Locates Antigravity's persisted transcript for `conversationId`, checking both
 * `<brainDir>/<id>/` and `<brainDir>/<id>/.system_generated/logs/`.
 * Prefers `transcript_full.jsonl`: the plain `transcript.jsonl` cuts long entries in the
 * middle (`<truncated N bytes>`), which can drop the closing `</subagent_instructions>`
 * tag and leave Iodine's hidden preamble visible as the first user message.
 */
export function findAgyTranscriptJsonl(
  conversationId: string,
  brainDirs: readonly string[] = defaultAgyBrainDirs(),
): string | null {
  if (!isValidId(conversationId)) return null;

  for (const dir of brainDirs) {
    for (const logDir of [path.join(dir, conversationId), path.join(dir, conversationId, '.system_generated', 'logs')]) {
      for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const candidate = path.join(logDir, name);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }

  return null;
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

export function extractAgyPreview(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, 1500);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        parts.push((item as { text: string }).text);
      }
    }
    if (parts.length > 0) return parts.join('\n').slice(0, 1500);
  }
  if (value !== null && value !== undefined) {
    try {
      return JSON.stringify(value).slice(0, 1500);
    } catch {
      return String(value).slice(0, 1500);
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

/**
 * Strips Antigravity's `<USER_REQUEST>` / `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>`
 * wrappers and Iodine's hidden `<subagent_instructions>` preamble from a persisted user step
 * so synced conversations display the same clean user message as the live view.
 */
export function extractCleanAgyUserMessage(raw: string): string {
  let text = raw;
  const userReqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (userReqMatch) {
    text = userReqMatch[1];
  }
  text = text.replace(/^\s*<subagent_instructions>[\s\S]*?<\/subagent_instructions>\s*/, '');
  return text.trim();
}

/**
 * Strips the leading `Created At:` / `Completed At:` timestamp header that
 * Antigravity prepends to `GENERIC` tool-output steps in `transcript.jsonl`.
 */
export function stripAgyGenericOutputHeader(raw: string): string {
  return raw.replace(/^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?/, '').trim();
}

/**
 * Unwraps JSON-encoded string values inside `transcript.jsonl` `tool_calls[].args`
 * (e.g. `"\"/path/to/file.ts\""` -> `"/path/to/file.ts"`).
 */
function normalizeAgyToolArgs(rawArgs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v === 'string' && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith('[') && v.endsWith(']')) || (v.startsWith('{') && v.endsWith('}')))) {
      try {
        out[k] = JSON.parse(v);
        continue;
      } catch {
        // leave as raw string
      }
    }
    out[k] = v;
  }
  return out;
}

/**
 * Parses an Antigravity `transcript.jsonl` file into Iodine's `history` and `uiMessages`.
 * Handles Antigravity's real transcript format:
 * - `type: "USER_INPUT"` (`<USER_REQUEST>` + optional `<subagent_instructions>` stripped cleanly)
 * - `type: "PLANNER_RESPONSE"` (`thinking`, `tool_calls`, and actual assistant reply `content`)
 * - `type: "GENERIC"` (tool execution outputs attached FIFO to the preceding `tool_calls`, never treated as assistant reply text)
 * Redacts secrets by default (`redactSecrets !== false`).
 */
export function parseAgyTranscriptJsonl(
  rawContent: string,
  options: { redactSecrets?: boolean } = {},
): ParsedAgyTranscript {
  const shouldRedact = options.redactSecrets !== false;
  const maybeRedact = (text: string): string => (shouldRedact ? redactSecrets(text) : text);

  const lines = rawContent.split(/\r?\n/);
  const uiMessages: AgyUiMessage[] = [];
  const history: ChatMessage[] = [];
  let latestTimestamp: number | null = null;
  let seq = 0;

  let currentAssistant: Extract<AgyUiMessage, { role: 'assistant' }> | null = null;
  let currentAssistantTextParts: string[] = [];
  const toolById = new Map<string, Extract<AgyUiBlock, { type: 'tool' }>>();
  // FIFO queue of tool blocks from PLANNER_RESPONSE awaiting their following GENERIC tool-output steps.
  let pendingToolQueue: Array<Extract<AgyUiBlock, { type: 'tool' }>> = [];

  const flushAssistant = () => {
    if (!currentAssistant) return;
    for (const b of currentAssistant.blocks) {
      if (b.type === 'tool') b.pending = false;
    }
    if (currentAssistant.blocks.length > 0) {
      uiMessages.push(currentAssistant);
      const combined = currentAssistantTextParts.join('\n\n').trim();
      history.push({ role: 'assistant', content: combined || '[Completed tool actions]' });
    }
    currentAssistant = null;
    currentAssistantTextParts = [];
    pendingToolQueue = [];
  };

  const ensureAssistant = (ts: number, idSeed?: string): Extract<AgyUiMessage, { role: 'assistant' }> => {
    if (!currentAssistant) {
      currentAssistant = {
        id: idSeed || `agy-a-${++seq}`,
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

    const ts = parseTimestamp(entry.created_at ?? entry.timestamp, latestTimestamp ?? Date.now());
    if (latestTimestamp === null || ts > latestTimestamp) latestTimestamp = ts;

    const source = typeof entry.source === 'string' ? entry.source.toUpperCase() : '';
    const role = typeof entry.role === 'string' ? entry.role.toLowerCase() : '';
    const entryType = typeof entry.type === 'string' ? entry.type.toUpperCase() : '';

    // 1. User message records
    if (source === 'USER_EXPLICIT' || source === 'USER' || role === 'user' || entryType === 'USER_INPUT') {
      const rawText = typeof entry.content === 'string'
        ? entry.content
        : typeof entry.text === 'string'
          ? entry.text
          : typeof (entry.message as { content?: unknown } | undefined)?.content === 'string'
            ? String((entry.message as { content: string }).content)
            : '';
      const cleaned = extractCleanAgyUserMessage(rawText);
      const text = maybeRedact(cleaned);
      if (!text) continue;
      flushAssistant();
      const id = typeof entry.id === 'string'
        ? `agy-u-${entry.id}`
        : typeof entry.step_index === 'number'
          ? `agy-u-${entry.step_index}`
          : `agy-u-${++seq}`;
      uiMessages.push({ id, role: 'user', content: text, timestamp: ts });
      history.push({ role: 'user', content: text });
      continue;
    }

    // 2. Tool output steps (`type: "GENERIC"` in real Antigravity transcripts)
    // Attach to the next pending tool block from the preceding PLANNER_RESPONSE; never treat as assistant reply text.
    if (entryType === 'GENERIC') {
      const nextTool = pendingToolQueue.shift();
      if (nextTool) {
        const rawOut = typeof entry.content === 'string'
          ? stripAgyGenericOutputHeader(entry.content)
          : extractAgyPreview(entry.output ?? entry.result ?? entry.content);
        nextTool.result = maybeRedact(rawOut.slice(0, 1500));
        const hasNonZeroExit = typeof entry.exit_code === 'number' && entry.exit_code !== 0;
        const statusStr = typeof entry.status === 'string' ? entry.status.toUpperCase() : '';
        nextTool.error = Boolean(hasNonZeroExit || statusStr === 'ERROR' || statusStr === 'FAILED' || entry.error);
        nextTool.pending = false;
      }
      continue;
    }

    // 3. Assistant / Model records (PLANNER_RESPONSE, thoughts, tool calls, tool results, text)
    if (
      source === 'MODEL'
      || role === 'assistant'
      || entryType === 'PLANNER_RESPONSE'
      || entryType === 'TEXT_RESPONSE'
      || entryType === 'THINKING'
      || entryType === 'TOOL_CALL'
      || entryType === 'TOOL_RESULT'
    ) {
      const assistant = ensureAssistant(
        ts,
        typeof entry.id === 'string'
          ? `agy-a-${entry.id}`
          : typeof entry.step_index === 'number'
            ? `agy-a-${entry.step_index}`
            : undefined,
      );

      // Thinking content
      const rawThought = typeof entry.thought === 'string'
        ? entry.thought
        : typeof entry.thinking === 'string'
          ? entry.thinking
          : (entryType === 'THINKING' && typeof entry.content === 'string' ? entry.content : '');
      if (rawThought.trim()) {
        const thought = maybeRedact(rawThought.trim());
        const last = assistant.blocks[assistant.blocks.length - 1];
        if (last?.type === 'thought') last.content += `\n${thought}`;
        else assistant.blocks.push({ type: 'thought', content: thought });
      }

      // Text response (keep before tool_calls when a PLANNER_RESPONSE contains both narration and tool calls)
      if (entryType !== 'THINKING' && entryType !== 'TOOL_RESULT' && entryType !== 'TOOL_CALL') {
        const rawText = typeof entry.content === 'string'
          ? entry.content
          : typeof entry.text === 'string'
            ? entry.text
            : typeof entry.response === 'string'
              ? entry.response
              : '';
        const text = maybeRedact(rawText.trim());
        if (text) {
          const last = assistant.blocks[assistant.blocks.length - 1];
          if (!(last?.type === 'text' && last.content === text)) {
            assistant.blocks.push({ type: 'text', content: text });
            currentAssistantTextParts.push(text);
          }
        }
      }

      // Tool calls array or single tool_call
      const toolCalls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls
        : entry.tool_call && typeof entry.tool_call === 'object'
          ? [entry.tool_call]
          : [];
      for (const tcRaw of toolCalls) {
        if (!tcRaw || typeof tcRaw !== 'object') continue;
        const tc = tcRaw as Record<string, unknown>;
        const name = typeof tc.name === 'string' ? tc.name : typeof tc.tool === 'string' ? tc.tool : '';
        if (!name) continue;
        const toolId = typeof tc.id === 'string' ? tc.id : `agy-t-${++seq}`;
        if (toolById.has(toolId)) continue;
        const rawInput = (tc.args ?? tc.input ?? tc.arguments ?? {}) as Record<string, unknown>;
        const normalizedInput = (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput))
          ? normalizeAgyToolArgs(rawInput)
          : {};
        const input = redactValue(normalizedInput, shouldRedact) as Record<string, unknown>;
        const resultRaw = tc.result ?? tc.output;
        const tb: Extract<AgyUiBlock, { type: 'tool' }> = {
          type: 'tool',
          id: toolId,
          name,
          input,
          ...(resultRaw !== undefined ? { result: maybeRedact(extractAgyPreview(resultRaw)) } : {}),
          ...(tc.error !== undefined || tc.is_error !== undefined ? { error: Boolean(tc.error || tc.is_error) } : {}),
          pending: false,
        };
        toolById.set(toolId, tb);
        assistant.blocks.push(tb);
        if (resultRaw === undefined) {
          pendingToolQueue.push(tb);
        }
      }

      // Separate explicit tool_result record (if present in non-GENERIC schemas)
      if (entryType === 'TOOL_RESULT' || (entry.tool_result && typeof entry.tool_result === 'object')) {
        const tr = (entry.tool_result && typeof entry.tool_result === 'object'
          ? entry.tool_result
          : entry) as Record<string, unknown>;
        const toolId = typeof tr.tool_call_id === 'string'
          ? tr.tool_call_id
          : typeof tr.tool_use_id === 'string'
            ? tr.tool_use_id
            : typeof tr.id === 'string'
              ? tr.id
              : '';
        const tb = toolId ? toolById.get(toolId) : pendingToolQueue.shift();
        if (tb) {
          tb.result = maybeRedact(extractAgyPreview(tr.output ?? tr.result ?? tr.content));
          tb.error = Boolean(tr.error || tr.is_error);
          tb.pending = false;
        }
      }
    }
  }

  flushAssistant();
  return { history, uiMessages, latestTimestamp };
}

/**
 * Syncs external turns from Antigravity CLI's persisted `transcript.jsonl` into an
 * Iodine `ConversationRecord`. Handles stale `'running'` recovery after hard crashes
 * and redacts secrets by default.
 */
export function syncAntigravitySessionRecord(
  workspacePath: string,
  record: ConversationRecord,
  options: {
    cacheRoot?: string;
    brainDirs?: readonly string[];
    persist?: boolean;
    redactSecrets?: boolean;
    isLiveRunning?: boolean;
  } = {},
): ConversationRecord {
  if (record.runtime !== 'antigravity' || !record.antigravityConversationId) return record;
  if (options.isLiveRunning) return record;

  const isStaleRunning = record.status === 'running';
  const jsonlPath = findAgyTranscriptJsonl(
    record.antigravityConversationId,
    options.brainDirs,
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
  // Records synced from the truncated transcript.jsonl can still show the hidden preamble;
  // re-parse those even when the file is not newer so they heal from transcript_full.jsonl.
  const firstUser = record.history.find(m => m.role === 'user');
  const needsRepair = Boolean(firstUser?.content.trimStart().startsWith('<subagent_instructions>'));
  if (!isStaleRunning && !needsRepair && record.antigravitySyncedAt !== undefined && mtimeMs <= record.antigravitySyncedAt && record.history.length > 0) {
    return record;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(jsonlPath, 'utf-8');
  } catch {
    return record;
  }

  const parsed = parseAgyTranscriptJsonl(raw, { redactSecrets: options.redactSecrets });
  if (parsed.uiMessages.length === 0) {
    if (!isStaleRunning) return record;
    const recovered: ConversationRecord = { ...record, status: 'aborted' };
    if (options.persist !== false && workspacePath) {
      try { saveConversationRecord(workspacePath, recovered, options.cacheRoot); } catch { /* best effort */ }
    }
    return recovered;
  }

  const hasNewerFile = record.antigravitySyncedAt === undefined || mtimeMs > record.antigravitySyncedAt;
  if (!isStaleRunning && !needsRepair && !hasNewerFile && parsed.history.length <= record.history.length) {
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
    antigravitySyncedAt: mtimeMs,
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

