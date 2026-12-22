export interface FileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children: FileNode[] | null;
  /** Whether this node is a symbolic link */
  isSymlink?: boolean;
}

export interface OpenFile {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  isDirty: boolean;
  language: string;
  isImage?: boolean;
  isPdf?: boolean;
  isDirectory?: boolean;
  isUrl?: boolean;
  url?: string;
  /** File opened from outside the current workspace via File > Open File… */
  isExternal?: boolean;
  /** Built-in Settings page (path is SETTINGS_TAB_PATH). */
  isSettings?: boolean;
  plan?: { body: string; revision: string };
}

export type SidebarView = 'explorer' | 'scm' | 'outline' | 'context';

export interface WorkspaceInfo {
  path: string | null;
  name: string | null;
}

export type UIBlock =
  | { type: 'text'; content: string }
  | { type: 'thought'; content: string }
  | { type: 'collapsible'; title: string; content: string }
  /** Meeting-summary ack: 'dismissed' = user replied some other way (renders nothing). */
  | { type: 'acknowledge'; status: 'pending' | 'done' | 'dismissed' }
  | { type: 'tool'; id: string; name: string; input: Record<string, unknown>;
      result?: string; error?: boolean; pending: boolean }
  | { type: 'command-approval'; id: string; command: string; reason: string; cwd: string | null;
      longRunning: boolean; status: 'pending' | 'approved' | 'rejected'; output: string;
      /** What a saved rule would cover, or null when this command can never be remembered. */
      rememberLabel?: string | null; directoryLabel?: string | null; similarLabel?: string | null; similarRuleLabel?: string | null; autoApproved?: boolean; autoApprovalReason?: string | null }
  | { type: 'web-approval'; id: string; url: string; status: 'pending' | 'approved' | 'rejected' }
  | { type: 'web-source'; url: string; toolCallId: string };

export type AttachmentMimeType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'application/pdf'
  | 'text/plain';

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: AttachmentMimeType;
  kind: 'image' | 'pdf' | 'text';
  /** Base64 data (without data: prefix) for images/PDFs; UTF-8 text for text/plain. */
  data: string;
  size: number;
}

export type UIMessage =
  | { id: string; role: 'user'; content: string; timestamp: number; attachments?: ChatAttachment[] }
  | { id: string; role: 'assistant'; blocks: UIBlock[]; isStreaming: boolean; timestamp: number };

export interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: ChatAttachment[];
}

export const SONNET_MODELS = [
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
  { id: 'claude-3-7-sonnet-20250219', label: 'Claude Sonnet 3.7' },
] as const;
