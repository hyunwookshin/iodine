import type { UIMessage } from '../types';

/** A workspace file the agent edited or opened in a past conversation. */
export interface AgentContextFile {
  /** Absolute path, as stored in open tabs and context chips. */
  path: string;
  /** Workspace-relative path, for display and the existence check. */
  relPath: string;
  edited: boolean;
  opened: boolean;
  /** Timestamp of the most recent message that touched the file. */
  lastSeen: number;
}

const EDIT_TOOLS = new Set(['edit_file', 'write_file']);
const OPEN_TOOLS = new Set(['open_file']);

/** Resolve a tool's path argument to a workspace-relative path, or null when it lies outside. */
function toRelativePath(raw: string, workspacePath: string): string | null {
  const root = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
  let p = raw.trim().replace(/\\/g, '/');
  if (p.startsWith(root + '/')) p = p.slice(root.length + 1);
  else if (p.startsWith('/') || /^[A-Za-z]:\//.test(p)) return null;
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

/**
 * Collect files from successful edit_file / write_file / open_file tool calls
 * across conversations, deduplicated and sorted most recent first.
 * read_file, pending and errored calls are ignored.
 */
export function extractAgentContextFiles(
  conversations: ReadonlyArray<{ uiMessages: UIMessage[] }>,
  workspacePath: string,
): AgentContextFile[] {
  const root = workspacePath.replace(/[/\\]+$/, '');
  // Order of discovery breaks ties between files touched in the same message.
  const byPath = new Map<string, AgentContextFile & { order: number }>();
  let order = 0;
  for (const conv of conversations) {
    for (const msg of conv.uiMessages ?? []) {
      if (msg.role !== 'assistant') continue;
      for (const block of msg.blocks) {
        if (block.type !== 'tool' || block.pending || block.error) continue;
        const edited = EDIT_TOOLS.has(block.name);
        const opened = OPEN_TOOLS.has(block.name);
        if (!edited && !opened) continue;
        const raw = block.input?.path;
        if (typeof raw !== 'string') continue;
        const relPath = toRelativePath(raw, root);
        if (!relPath) continue;
        order++;
        const existing = byPath.get(relPath);
        if (existing) {
          existing.edited ||= edited;
          existing.opened ||= opened;
          if (msg.timestamp >= existing.lastSeen) {
            existing.lastSeen = msg.timestamp;
            existing.order = order;
          }
        } else {
          byPath.set(relPath, { path: `${root}/${relPath}`, relPath, edited, opened, lastSeen: msg.timestamp, order });
        }
      }
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.lastSeen - a.lastSeen || b.order - a.order)
    .map(({ order: _order, ...file }) => file);
}
