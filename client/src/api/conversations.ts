import type { UIMessage, HistoryMessage } from '../types';

const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';

export type SubagentRuntimeKind = 'local' | 'ssh' | 'docker';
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
  /** Optional subagent metadata — omitted for root/legacy conversations. */
  parentId?: string;
  rootId?: string;
  depth?: number;
  runtime?: SubagentRuntimeKind;
  provider?: string;
  model?: string;
  status?: SubagentStatus;
  forkContext?: SubagentForkContext;
  taskUpdates?: SubagentTaskUpdate[];
}

export async function fetchConversations(workspacePath: string): Promise<ConversationRecord[]> {
  const res = await fetch(`${API_BASE}/api/conversations?workspacePath=${encodeURIComponent(workspacePath)}`);
  if (!res.ok) throw new Error(`Failed to load conversations (HTTP ${res.status})`);
  return res.json();
}

export async function fetchConversationById(workspacePath: string, id: string): Promise<ConversationRecord> {
  const res = await fetch(`${API_BASE}/api/conversations/${encodeURIComponent(id)}?workspacePath=${encodeURIComponent(workspacePath)}`);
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
