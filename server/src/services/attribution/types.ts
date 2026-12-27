/** Who wrote a line. 'base' = unchanged since HEAD; 'user' = saved in the editor. */
export type WriterId = 'base' | 'user' | 'external' | `edit:${string}`;

export type AttributionRuntimeKind = 'local' | 'claude-code' | 'antigravity';
export type AttributionEventKind = 'tool' | 'user' | 'external' | 'command';

export interface LineEntry {
  writer: WriterId;
  /** Earlier non-base writers of this line, newest first, capped at 4 (for "X, over Y"). */
  over?: WriterId[];
  /** True when overlapping external CLI or command windows could not separate two writers. */
  ambiguous?: boolean;
}

export interface Tombstone {
  /** Lines removed together, as they read in HEAD or the last state. */
  text: string[];
  /** Writer that removed these lines. */
  writer: WriterId;
  /** 0-based index of the current line they sat above; lines.length = end of file. */
  before: number;
  ambiguous?: boolean;
}

export interface AttributionRecord {
  version: 1;
  /** Workspace-relative path with '/' separators. */
  path: string;
  /** Blob hash of the file at HEAD ('' when HEAD lacks it). */
  headHash: string;
  /** SHA-1 of the normalized content these entries describe. */
  contentHash: string;
  /** Parallel to content lines: lines.length === content line count. */
  lines: LineEntry[];
  tombstones: Tombstone[];
  updatedAt: number;
}

/** One write, appended to the edit log. */
export interface EditEvent {
  /** = toolCallId for tool calls, else a uuid. */
  editId: string;
  kind: AttributionEventKind;
  path: string;
  toolCallId?: string;
  toolName?: string;
  /** Root conversation or subagent id that made the call. */
  conversationId?: string;
  rootConversationId?: string;
  /** Role title, or "Subagent (model)", or "Parent agent". */
  agentLabel?: string;
  roleId?: string;
  runtime?: AttributionRuntimeKind;
  ambiguous?: boolean;
  /** Name of another overlapping writer when ambiguous is true. */
  ambiguousWith?: string;
  linesAdded: number;
  linesRemoved: number;
  at: number;
}

/** Metadata passed from capture points into executeTool / AttributionStore.recordWrite. */
export interface AttributionWriterContext {
  kind?: AttributionEventKind;
  toolCallId?: string;
  toolName?: string;
  conversationId?: string;
  rootConversationId?: string;
  agentLabel?: string;
  roleId?: string;
  runtime?: AttributionRuntimeKind;
  ambiguous?: boolean;
  ambiguousWith?: string;
}

/** Writer entry exposed in WorkingDiff.writers keyed by WriterId. */
export interface WorkingDiffWriter {
  kind: AttributionEventKind | 'base';
  label: string;
  toolName?: string;
  toolCallId?: string;
  conversationId?: string;
  rootConversationId?: string;
  roleId?: string;
  runtime?: AttributionRuntimeKind;
  ambiguous?: boolean;
  ambiguousWith?: string;
  at?: number;
}

