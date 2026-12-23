import type { UIMessage, HistoryMessage } from '../types';
import type { SubagentRole } from '../settings/subagentRoles';

const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';

export type SubagentRuntimeKind = 'local' | 'claude-code' | 'antigravity' | 'ssh' | 'docker';
export type SubagentStatus = 'running' | 'idle' | 'completed' | 'error' | 'aborted';

export interface SubagentForkContext {
  task: string;
  relevantFiles?: string[];
  context?: string;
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
  history: HistoryMessage[];
  uiMessages: UIMessage[];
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
  /** ID of the parent's `fork_subagent` tool call that started this subagent. */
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

export async function fetchConversations(workspacePath: string, redactSecrets = true): Promise<ConversationRecord[]> {
  const params = new URLSearchParams({ workspacePath, redactSecrets: String(redactSecrets) });
  const res = await fetch(`${API_BASE}/api/conversations?${params.toString()}`);
  if (!res.ok) throw new Error(`Failed to load conversations (HTTP ${res.status})`);
  return res.json();
}

export async function fetchConversationById(workspacePath: string, id: string, redactSecrets = true): Promise<ConversationRecord> {
  const params = new URLSearchParams({ workspacePath, redactSecrets: String(redactSecrets) });
  const res = await fetch(`${API_BASE}/api/conversations/${encodeURIComponent(id)}?${params.toString()}`);
  if (!res.ok) throw new Error(`Failed to load conversation (HTTP ${res.status})`);
  return res.json();
}

export async function saveConversation(workspacePath: string, conv: ConversationRecord): Promise<void> {
  const res = await fetch(`${API_BASE}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspacePath, ...conv }),
  });
  if (!res.ok) throw new Error(`Failed to save conversation (HTTP ${res.status})`);
}

export async function deleteConversation(workspacePath: string, id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/conversations/${encodeURIComponent(id)}?workspacePath=${encodeURIComponent(workspacePath)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error(`Failed to delete conversation (HTTP ${res.status})`);
}

export async function clearConversations(workspacePath: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/conversations?workspacePath=${encodeURIComponent(workspacePath)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error(`Failed to clear conversations (HTTP ${res.status})`);
}
