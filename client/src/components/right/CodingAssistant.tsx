import { useState, useEffect, useRef, useCallback, useMemo, useImperativeHandle, forwardRef, KeyboardEvent } from 'react';
import { diffRows } from '../../utils/editDiff';
import { useViewScrollMemory } from '../../hooks/useViewScrollMemory';
import { formatCountdown, formatTimerDuration, useConversationTimers } from '../../hooks/useConversationTimers';
import { stopBackgroundSubagents, useBackgroundSubagents } from '../../hooks/useBackgroundSubagents';
import ReactMarkdown from 'react-markdown';
import { parseQuestions, PlanningQuestions } from './PlanningQuestions';
import remarkGfm from 'remark-gfm';
import { useCodingAssistant } from '../../hooks/useCodingAssistant';
import { openWorkspace, fetchOverallDiff } from '../../api/files';
import { fetchConversations, fetchConversationById, deleteConversation as apiDeleteConversation, type ConversationRecord } from '../../api/conversations';
import { SUBAGENT_STALE_MS, SubagentActivity } from './SubagentActivity';
import { AgentTree } from './AgentTree';
import { AncestryBreadcrumb, ConversationTreeList, buildConversationTreeIndex, externalSessionIdOf, getConversationAncestry, isAntigravityConversation, isClaudeCodeConversation } from './ConversationTreeList';
import { ClaudeSessionIdDialog, type ExternalSessionProvider } from './ClaudeSessionIdDialog';
import { WebApprovalBlock, WebSourceBlock } from './WebFetchBlocks';
import { UIMessage, UIBlock, ChatAttachment, AttachmentMimeType } from '../../types';
import { PROVIDERS, PROVIDER_ICONS } from '../../providers';
import type { Provider } from '../../providers';
import type { FileNode } from '../../types';
import { FilePathLink } from '../editor/FilePathLink';
import { parseFilePath, resolveFromRoot } from '../../utils/filePath';
import { RevertButton } from './RevertButton';
import { TurnCopyOverlay } from './TurnCopyOverlay';
import { InlineSystemGraph } from './InlineSystemGraph';
import type { SystemGraph } from '../../api/files';
import { useSetting } from '../../settings';

const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';

const SPEECH_OPTIONS = [
  { id: 'google', label: 'Gemini', model: 'gemini-2.5-flash-preview-tts' },
  { id: 'openai', label: 'OpenAI', model: 'tts-1-hd' },
] as const;

function pathArgument(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const values = Object.values(input as Record<string, unknown>);
  return (values.find(value => typeof value === 'string' && value.includes('/')) as string | undefined) ?? null;
}

function argumentSummary(input: unknown): string | null {
  const path = pathArgument(input);
  if (!path) return null;
  const parts = path.split('/').filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2] + '/' + parts[parts.length - 1] : parts[0] ?? null;
}

/** read_file uses start_line, open_file uses line. */
function lineArgument(input: unknown): number | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  const line = record.line ?? record.start_line;
  return typeof line === 'number' ? line : undefined;
}

/** Line-level red/green diff of an edit_file call, built from its old_string and new_string. */
function EditDiff({ oldText, newText }: { oldText: string; newText: string }) {
  const rows = useMemo(() => diffRows(oldText, newText), [oldText, newText]);
  const added = rows.filter(row => row.kind === 'add').length;
  const removed = rows.filter(row => row.kind === 'del').length;
  return (
    <>
      <div style={{ color: 'var(--color-text-secondary)', marginBottom: 4 }}>Changes: <span style={{ color: '#4ec9b0' }}>+{added}</span> <span style={{ color: '#f48771' }}>−{removed}</span></div>
      <div style={{ background: 'var(--color-bg-editor)', border: '1px solid var(--color-border)', borderRadius: 5, fontSize: 10, maxHeight: 320, overflowY: 'auto' }}>
        {rows.map((row, index) => (
          <div key={index} style={{ display: 'flex', background: row.kind === 'add' ? '#4ec9b01f' : row.kind === 'del' ? '#f487711f' : 'transparent' }}>
            <span style={{ width: 18, flexShrink: 0, textAlign: 'center', userSelect: 'none', color: row.kind === 'add' ? '#4ec9b0' : row.kind === 'del' ? '#f48771' : 'var(--color-text-secondary)' }}>{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '}</span>
            <span style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--color-text-primary)' }}>{row.text || ' '}</span>
          </div>
        ))}
      </div>
    </>
  );
}

function extractSubagentId(block: UIBlock & { type: 'tool' }): string | null {
  if (block.name !== 'fork_subagent' && block.name !== 'message_subagent') return null;
  if (typeof block.input?.subagent_id === 'string' && block.input.subagent_id.trim()) {
    return block.input.subagent_id.trim();
  }
  if (typeof block.result === 'string') {
    const match = block.result.match(/\[subagent:([A-Za-z0-9_-]+)\]/);
    if (match) return match[1];
  }
  return null;
}

/**
 * Subagent a tool block refers to. A waited `fork_subagent` only reports the ID in its result
 * when the child finishes, so while it runs the ID comes from the child record's `forkToolCallId`.
 */
export function resolveSubagentId(block: UIBlock & { type: 'tool' }, subagentIdsByToolCall?: ReadonlyMap<string, string>): string | null {
  return extractSubagentId(block)
    ?? (block.name === 'fork_subagent' ? subagentIdsByToolCall?.get(block.id) ?? null : null);
}

export { SUBAGENT_STALE_MS, SubagentActivity };

export function ToolBlock({ block, subagentId = extractSubagentId(block), subagentActivity = null, workspacePath, onNavigateToLine, onReverted, onOpenSubagent, externalSubagentProvider, highlighted = false }: { block: UIBlock & { type: 'tool' }; subagentId?: string | null; /** Set while the linked subagent is running: when its last update arrived. */ subagentActivity?: { lastUpdateAt: number } | null; workspacePath: string | null; onNavigateToLine?: (filePath: string, line: number, endLine?: number, startCol?: number, endCol?: number) => void; onReverted?: (path: string) => void; onOpenSubagent?: (subagentId: string) => void; externalSubagentProvider?: ExternalSessionProvider | null; highlighted?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const inputStr = JSON.stringify(block.input, null, 2);
  const editInput = block.name === 'edit_file' && block.input && typeof block.input === 'object' ? block.input as Record<string, unknown> : null;
  const editDiff = editInput && typeof editInput.old_string === 'string' && typeof editInput.new_string === 'string' ? { oldText: editInput.old_string, newText: editInput.new_string } : null;
  const pathLabel = argumentSummary(block.input);
  const fullPath = pathArgument(block.input);
  const openTarget = fullPath && workspacePath && onNavigateToLine && parseFilePath(fullPath) ? fullPath : null;
  const labelStyle: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--color-text-primary)' };
  const canRevert = !!onReverted && !block.pending && !block.error && (block.name === 'write_file' || block.name === 'edit_file');
  const subagentLabel = (block.name === 'fork_subagent' && typeof block.input?.summary === 'string') ? block.input.summary : null;
  const inferredProvider: ExternalSessionProvider | null = externalSubagentProvider
    ?? (block.name === 'fork_subagent' && (block.input?.model === 'claude-code' || block.input?.runtime === 'claude-code')
      ? 'claude-code'
      : block.name === 'fork_subagent' && (block.input?.model === 'antigravity' || block.input?.runtime === 'antigravity')
        ? 'antigravity'
        : null);
  const isExternal = inferredProvider !== null;
  const cliColor = inferredProvider === 'antigravity' ? 'var(--color-antigravity)' : 'var(--color-claude-code)';
  const cliBg = inferredProvider === 'antigravity' ? 'var(--color-antigravity-bg)' : 'var(--color-claude-code-bg)';
  const cliBorder = inferredProvider === 'antigravity' ? 'var(--color-antigravity-border)' : 'var(--color-claude-code-border)';
  const cliLabel = inferredProvider === 'antigravity' ? 'Antigravity' : 'Claude Code';
  // A parallel subagent keeps running after its fork block has returned.
  const running = block.pending || subagentActivity !== null;
  return (
    <div
      data-tool-call-id={block.id}
      data-tool-highlighted={highlighted ? 'true' : undefined}
      style={{
        background: 'var(--color-bg-subtle)',
        border: highlighted
          ? '1px solid var(--color-accent)'
          : isExternal
            ? `1px solid ${cliBorder}`
            : '1px solid var(--color-border)',
        borderLeft: isExternal ? `3px solid ${cliColor}` : undefined,
        boxShadow: highlighted ? '0 0 0 2px var(--color-accent)' : undefined,
        borderRadius: 6,
        marginBottom: 6,
        overflow: 'hidden',
        transition: 'box-shadow 0.25s ease, border-color 0.25s ease',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <button onClick={() => setExpanded(e => !e)} style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '7px 12px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)', fontSize: 11, textAlign: 'left' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <span style={{ width: 16, height: 16, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: '50%', background: running ? 'var(--tone-warning-bg)' : block.error ? 'var(--tone-error-bg)' : isExternal ? cliBg : 'var(--tone-success-bg)', color: running ? 'var(--tone-warning-fg)' : block.error ? 'var(--tone-error-fg)' : isExternal ? cliColor : 'var(--tone-success-fg)', fontSize: 10, fontWeight: 700, flexShrink: 0 }}>{subagentActivity ? <SubagentActivity lastUpdateAt={subagentActivity.lastUpdateAt} /> : running ? '…' : block.error ? '✕' : '✓'}</span>
            <span style={{ fontFamily: 'monospace', fontWeight: 600, flexShrink: 0 }}>{block.name}</span>
            {isExternal && (
              <span style={{ padding: '0px 6px', borderRadius: 'var(--radius-pill)', fontSize: 9, fontWeight: 700, background: cliBg, color: cliColor, flexShrink: 0 }}>
                {cliLabel}
              </span>
            )}
            {subagentLabel && <span style={labelStyle}>· {subagentLabel}</span>}
            {!subagentLabel && pathLabel && (openTarget
              ? <FilePathLink path={openTarget} style={{ ...labelStyle, fontFamily: 'inherit' }} onOpen={() => onNavigateToLine!(resolveFromRoot(openTarget, workspacePath!), lineArgument(block.input) ?? 1)}>· {pathLabel}</FilePathLink>
              : <span style={labelStyle}>· {pathLabel}</span>)}
            {block.pending && !subagentActivity && <span style={{ fontSize: 10, fontStyle: 'italic', flexShrink: 0 }}>running…</span>}
          </span>
          <span style={{ fontSize: 10, flexShrink: 0 }}>{expanded ? '▲' : '▼'}</span>
        </button>
        {subagentId && onOpenSubagent && (
          <button
            type="button"
            onClick={e => { e.stopPropagation(); onOpenSubagent(subagentId); }}
            title="Inspect subagent conversation (read-only)"
            style={{
              marginRight: 8,
              padding: '2px 8px',
              fontSize: 10,
              fontWeight: 600,
              background: isExternal ? cliBg : 'var(--tone-accent-bg)',
              border: 'none',
              borderRadius: 'var(--radius-pill)',
              color: isExternal ? cliColor : 'var(--tone-accent-fg)',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            View →
          </button>
        )}
      </div>
      {expanded && <div style={{ padding: '0 12px 10px', fontSize: 11, fontFamily: 'monospace' }}>{editDiff ? <EditDiff oldText={editDiff.oldText} newText={editDiff.newText} /> : <><div style={{ color: 'var(--color-text-secondary)', marginBottom: 4 }}>Arguments:</div><pre style={{ margin: 0, padding: '7px 8px', background: 'var(--color-bg-editor)', border: '1px solid var(--color-border)', borderRadius: 5, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--color-text-primary)', fontSize: 10 }}>{inputStr}</pre></>}{block.result !== undefined && <><div style={{ color: 'var(--color-text-secondary)', marginTop: 8, marginBottom: 4 }}>{block.error ? 'Error:' : 'Output:'}</div><pre style={{ margin: 0, padding: '7px 8px', background: 'var(--color-bg-code)', border: '1px solid var(--color-border)', borderRadius: 5, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: block.error ? '#f48771' : 'var(--color-text-primary)', fontSize: 10, maxHeight: 220, overflowY: 'auto' }}>{block.result}</pre></>}{canRevert && <div style={{ marginTop: 8 }}><RevertButton toolCallId={block.id} onReverted={onReverted!} /></div>}</div>}
    </div>
  );
}

function ThoughtBlock({ block }: { block: UIBlock & { type: 'thought' } }) {
  return <div style={{ background: 'var(--color-bg-subtler)', borderLeft: '3px solid var(--tone-accent-fg)', borderRadius: 6, padding: '6px 10px', marginBottom: 6, fontSize: 12, fontStyle: 'italic', color: 'var(--color-text-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{block.content}</div>;
}

type ApprovalScope = 'exact' | 'directory' | 'similar' | 'chat';

function CommandApprovalBlock({ block, onApprove, onReject }: { block: UIBlock & { type: 'command-approval' }; onApprove: (scope?: ApprovalScope) => void; onReject: () => void }) {
  const outputRef = useRef<HTMLPreElement>(null);
  const isPending = block.status === 'pending';
  const isApproved = block.status === 'approved';
  useEffect(() => { if (outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight; }, [block.output]);
  const tone = isPending ? 'warning' : isApproved ? 'success' : 'error';
  const borderColor = isPending ? 'var(--tone-warning-bg)' : 'var(--color-border)';
  const statusColor = `var(--tone-${tone}-fg)`;
  const statusBg = `var(--tone-${tone}-bg)`;
  // Approval hierarchy: filled primary → tonal → outlined → text.
  const ruleButtonStyle: React.CSSProperties = { background: 'transparent', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-pill)', color: 'var(--color-text-primary)', fontSize: 11, padding: '5px 13px', cursor: 'pointer' };

  return <div style={{ background: 'var(--color-bg-subtle)', border: `1px solid ${borderColor}`, borderRadius: 6, marginBottom: 8, overflow: 'hidden' }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '7px 10px', background: 'var(--color-bg-subtler)', borderBottom: '1px solid var(--color-border)' }}>
      <span style={{ fontSize: 11, fontWeight: 600 }}>Terminal command</span>
      <span style={{ fontSize: 10, color: statusColor, background: statusBg, borderRadius: 'var(--radius-pill)', padding: '2px 8px' }}>{isPending ? 'waiting for approval' : isApproved ? (block.autoApproved ? 'auto-approved' : 'approved') : 'rejected'}</span>
    </div>
    <div style={{ padding: '8px 10px' }}>
      <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginBottom: 5 }}>{block.reason}</div>
      <pre style={{ margin: '0 0 6px', padding: '7px 9px', background: 'var(--color-bg-editor)', border: '1px solid var(--color-border)', borderRadius: 5, fontSize: 12, fontFamily: 'monospace', color: 'var(--color-code-text)', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>$ {block.command}</pre>
      {block.cwd && <div style={{ fontSize: 10, color: 'var(--color-text-secondary)', marginBottom: 6 }}>in {block.cwd}</div>}
      {block.autoApprovalReason && <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginBottom: 6 }}>{block.autoApprovalReason}</div>}
      {isPending && block.similarRuleLabel && <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginBottom: 6 }}>Similar to saved approval: {block.similarRuleLabel}. This command still needs approval.</div>}
      {isPending && <><div style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginTop: 8 }}>Choose how broadly to remember this approval.</div><div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
        <button onClick={() => onApprove()} style={{ ...ruleButtonStyle, background: 'var(--tone-primary-bg)', borderColor: 'transparent', color: 'var(--tone-primary-fg)', fontWeight: 600 }}>✓ Approve once</button>
        <button onClick={() => onApprove('chat')} title="Run this and all future terminal commands in this chat without asking again until reload" style={{ ...ruleButtonStyle, background: 'var(--tone-accent-bg)', borderColor: 'transparent', color: 'var(--tone-accent-fg)' }}>✓ Approve All (this chat)</button>
        {block.rememberLabel && <button onClick={() => onApprove('exact')} title={`Stops asking for ${block.rememberLabel}`} style={ruleButtonStyle}>✓ Remember exact command</button>}
        {block.directoryLabel && <button onClick={() => onApprove('directory')} title={`Stops asking for ${block.directoryLabel}`} style={ruleButtonStyle}>✓ Remember command in this folder</button>}
        {block.similarLabel && <button onClick={() => onApprove('similar')} title={`Stops asking for ${block.similarLabel}`} style={ruleButtonStyle}>✓ Remember similar commands in this project</button>}
        <button onClick={onReject} style={{ ...ruleButtonStyle, borderColor: 'transparent', color: 'var(--tone-error-fg)' }}>✕ Reject</button>
      </div></>}
      {block.output && <pre ref={outputRef} style={{ marginTop: 8, padding: '7px 9px', background: 'var(--color-bg-code)', border: '1px solid var(--color-border)', borderRadius: 5, fontSize: 11, fontFamily: 'monospace', color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 220, overflowY: 'auto' }}>{block.output}</pre>}
    </div>
  </div>;
}

function CodeBlock({ className, children }: React.ComponentPropsWithoutRef<'code'>) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const text = String(children).replace(/\n$/, '');

  useEffect(() => () => {
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <pre className="md-pre" style={{ position: 'relative' }}>
      <button
        type="button"
        onClick={handleCopy}
        aria-label={copied ? 'Code copied' : 'Copy code'}
        title={copied ? 'Code copied' : 'Copy code'}
        style={{ position: 'absolute', top: 6, right: 6, padding: '2px 8px', fontSize: 10, background: copied ? 'var(--tone-success-bg)' : 'var(--tone-neutral-bg)', border: 'none', borderRadius: 'var(--radius-xs)', color: copied ? 'var(--tone-success-fg)' : 'var(--tone-neutral-fg)', cursor: 'pointer', lineHeight: '16px' }}
      >
        {copied ? 'Copied!' : 'Copy'}
      </button>
      <code className={className}>{children}</code>
    </pre>
  );
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatConversationDate(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (isToday) return `Today at ${time}`;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) + ' at ' + time;
}

function MicIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
      <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
      <line x1="12" y1="19" x2="12" y2="23"/>
      <line x1="8" y1="23" x2="16" y2="23"/>
    </svg>
  );
}

function PaperclipIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>
    </svg>
  );
}

const ATTACHMENT_TYPES: Record<string, { mimeType: AttachmentMimeType; kind: ChatAttachment['kind'] }> = {
  png: { mimeType: 'image/png', kind: 'image' },
  jpg: { mimeType: 'image/jpeg', kind: 'image' },
  jpeg: { mimeType: 'image/jpeg', kind: 'image' },
  gif: { mimeType: 'image/gif', kind: 'image' },
  pdf: { mimeType: 'application/pdf', kind: 'pdf' },
  txt: { mimeType: 'text/plain', kind: 'text' },
};
const ATTACHMENT_ACCEPT = Object.keys(ATTACHMENT_TYPES).map(ext => '.' + ext).join(',');
const MAX_ATTACHMENTS = 10;
// Anthropic caps images at 5 MB; PDFs and text get more room. The server enforces the same ceiling.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

async function readAttachment(file: File): Promise<ChatAttachment> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const type = ATTACHMENT_TYPES[ext];
  if (!type) throw new Error(`${file.name}: only ${ATTACHMENT_ACCEPT.replace(/,/g, ', ')} files can be attached`);
  const limit = type.kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (file.size > limit) throw new Error(`${file.name} is larger than ${limit / 1024 / 1024} MB`);
  const data = type.kind === 'text'
    ? await file.text()
    : await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
      reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`));
      reader.readAsDataURL(file);
    });
  return { id: crypto.randomUUID(), name: file.name, mimeType: type.mimeType, kind: type.kind, data, size: file.size };
}

function AttachmentChip({ attachment, onRemove }: { attachment: ChatAttachment; onRemove?: () => void }) {
  const isImage = attachment.kind === 'image';
  return (
    <div title={attachment.name} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 5, background: 'var(--color-bg-subtle)', border: '1px solid var(--color-border)', borderRadius: 8, padding: isImage ? 2 : '3px 8px', fontSize: 11, color: 'var(--color-text-secondary)', maxWidth: 180 }}>
      {isImage
        ? <img src={`data:${attachment.mimeType};base64,${attachment.data}`} alt={attachment.name} style={{ display: 'block', width: 48, height: 48, objectFit: 'cover', borderRadius: 6 }} />
        : <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{attachment.name}</span>}
      {onRemove && <button onClick={onRemove} title="Remove attachment" style={isImage
        ? { position: 'absolute', top: -6, right: -6, width: 16, height: 16, borderRadius: '50%', border: '1px solid var(--color-border)', background: 'var(--color-bg-sidebar)', color: 'var(--color-text-secondary)', cursor: 'pointer', fontSize: 11, lineHeight: 1, padding: 0 }
        : { background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)', fontSize: 12, lineHeight: 1, padding: '0 1px', flexShrink: 0 }}>×</button>}
    </div>
  );
}

function UserMessageBubble({ msg, label = 'You' }: { msg: UIMessage & { role: 'user' }; label?: string }) {
  return (
    <TurnCopyOverlay
      align="user"
      headerLabel={label}
      timestampText={formatTime(msg.timestamp)}
      copyText={msg.content}
    >
      {msg.attachments && msg.attachments.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 4, marginBottom: msg.content ? 4 : 0 }}>{msg.attachments.map(att => <AttachmentChip key={att.id} attachment={att} />)}</div>}
      {msg.content && <div style={{ background: 'var(--color-bg-user-bubble)', borderRadius: 16, padding: '8px 10px', fontSize: 13, color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', textAlign: 'left' }}>{msg.content}</div>}
    </TurnCopyOverlay>
  );
}

function SpeakingWave() {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'flex-end', gap: 2, height: 12 }}>
      {[0, 0.15, 0.05, 0.25, 0.1, 0.2, 0.08].map((delay, i) => (
        <span key={i} className="wave-bar" style={{ display: 'inline-block', width: 2, borderRadius: 1, background: 'currentColor', animationDelay: `${delay}s` }} />
      ))}
    </span>
  );
}

function MessageBubble({ msg, isLast, sendApproval, sendWebApproval, onAnswers, onSuggestion, onVerbally, isSpeaking, isVerballyLoading, onReverted, workspacePath, onNavigateToLine, onAcknowledge, acknowledgeDisabled, readOnly, onOpenSubagent, externalSubagentProviders, subagentIdsByToolCall, subagentActivityOf, highlightedToolCallId }: { msg: UIMessage; isLast: boolean; onAnswers?: (text: string) => void; onAcknowledge?: () => void; acknowledgeDisabled?: boolean; sendApproval: (id: string, approved: boolean, scope?: ApprovalScope) => void; sendWebApproval: (id: string, approved: boolean) => void; onSuggestion: (text: string) => void; onVerbally?: (text: string) => void; isSpeaking?: boolean; isVerballyLoading?: boolean; onReverted?: (path: string) => void; workspacePath: string | null; onNavigateToLine?: (filePath: string, line: number, endLine?: number, startCol?: number, endCol?: number) => void; readOnly?: boolean; onOpenSubagent?: (subagentId: string) => void; externalSubagentProviders?: ReadonlyMap<string, ExternalSessionProvider>; subagentIdsByToolCall?: ReadonlyMap<string, string>; subagentActivityOf?: (subagentId: string) => { lastUpdateAt: number } | null; highlightedToolCallId?: string | null }) {
  if (msg.role === 'user') return <UserMessageBubble msg={msg} label={readOnly ? 'Parent Agent' : 'You'} />;
  const isStreaming = msg.isStreaming;
  const hasFileTool = !readOnly && msg.blocks.some(block => block.type === 'tool' && (block.name === 'read_file' || block.name === 'write_file'));
  const assistantText = !isStreaming ? msg.blocks.filter((b): b is UIBlock & { type: 'text' } => b.type === 'text').map(b => b.content).join('\n\n').trim() : '';
  const verballyText = !readOnly ? assistantText : '';
  const chipStyle = (active: boolean): React.CSSProperties => ({ background: active ? 'var(--tone-accent-bg)' : 'var(--tone-neutral-bg)', border: '1px solid transparent', borderRadius: 'var(--radius-pill)', color: active ? 'var(--tone-accent-fg)' : 'var(--tone-neutral-fg)', cursor: 'pointer', fontSize: 11, padding: active ? '5px 22px' : '5px 10px', marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 5, transition: 'padding 0.4s ease, background 0.2s ease, border-color 0.2s ease, color 0.2s ease' });
  // Paths only become links once the message is complete — a half-streamed path can match too.
  const codeComponent = ({ className, children, ...props }: React.ComponentPropsWithoutRef<'code'>) => {
    if (className?.startsWith('language-')) return <CodeBlock className={className} {...props}>{children}</CodeBlock>;
    const parsed = !isStreaming && workspacePath && onNavigateToLine ? parseFilePath(String(children)) : null;
    // An extension is required so prose like `and/or` stays plain text.
    if (parsed?.extension) {
      return <FilePathLink {...props} className="md-code-inline" path={parsed.path} onOpen={() => onNavigateToLine!(resolveFromRoot(parsed.path, workspacePath!), parsed.line ?? 1)}>{children}</FilePathLink>;
    }
    return <code className="md-code-inline" {...props}>{children}</code>;
  };
  return <TurnCopyOverlay headerLabel={readOnly ? 'Subagent' : 'Assistant'} timestampText={formatTime(msg.timestamp)} copyText={assistantText} disabled={isStreaming}>{msg.blocks.map((block, i) => { if (block.type === 'text') {
    const lastBlock = i === msg.blocks.length - 1;
    const marker = block.content.indexOf('```planning-questions');
    if (marker >= 0) {
      const markdown = (text: string) => text && <div className="md-body"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ code: codeComponent }}>{text}</ReactMarkdown></div>;
      if (isStreaming && lastBlock) return <div key={i}>
        {markdown(block.content.slice(0, marker))}
        <div role="status">Preparing questions…</div>
      </div>;
      const quiz = parseQuestions(block.content);
      if (quiz) return <div key={i}>
        {markdown(quiz.before)}
        <PlanningQuestions questions={quiz.questions} active={!readOnly && isLast && lastBlock && !isStreaming} onSend={readOnly ? undefined : onAnswers} />
        {markdown(quiz.after)}
      </div>;
    }
    const showCursor = isStreaming && isLast && lastBlock; return <div key={i}><div className="md-body"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ code: codeComponent }}>{block.content}</ReactMarkdown>{showCursor && <span style={{ animation: 'blink 1s step-end infinite', opacity: 1 }}>▌</span>}</div></div>; } if (block.type === 'thought') return <ThoughtBlock key={i} block={block} />; if (block.type === 'collapsible') return <details key={i} style={{ margin: '8px 0', fontSize: 12 }}><summary style={{ cursor: 'pointer', color: 'var(--color-text-secondary)', fontWeight: 600 }}>{block.title}</summary><div className="md-body" style={{ marginTop: 6 }}><ReactMarkdown remarkPlugins={[remarkGfm]}>{block.content}</ReactMarkdown></div></details>; if (block.type === 'acknowledge') return !readOnly && block.status === 'pending' && onAcknowledge ? <div key={i} style={{ margin: '8px 0' }}><button onClick={onAcknowledge} disabled={acknowledgeDisabled} className={acknowledgeDisabled ? undefined : 'ack-pulse'} style={{ ...chipStyle(false), cursor: acknowledgeDisabled ? 'default' : 'pointer', opacity: acknowledgeDisabled ? 0.5 : 1, ...(acknowledgeDisabled ? {} : { background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)', fontWeight: 600 }) }}>Acknowledge</button></div> : null; if (block.type === 'command-approval') return <CommandApprovalBlock key={block.id} block={block} onApprove={scope => void sendApproval(block.id, true, scope)} onReject={() => void sendApproval(block.id, false)} />; if (block.type === 'web-approval') return <WebApprovalBlock key={block.id} block={block} readOnly={readOnly} onApprove={() => void sendWebApproval(block.id, true)} onReject={() => void sendWebApproval(block.id, false)} />; if (block.type === 'web-source') return <WebSourceBlock key={`${block.toolCallId}-${block.url}`} block={block} />; const linkedSubagentId = resolveSubagentId(block, subagentIdsByToolCall); return <ToolBlock key={i} block={block} subagentId={linkedSubagentId} subagentActivity={linkedSubagentId ? subagentActivityOf?.(linkedSubagentId) ?? null : null} workspacePath={workspacePath} onNavigateToLine={onNavigateToLine} onReverted={readOnly ? undefined : onReverted} onOpenSubagent={onOpenSubagent} externalSubagentProvider={linkedSubagentId ? (externalSubagentProviders?.get(linkedSubagentId) ?? null) : null} highlighted={highlightedToolCallId === block.id} />; })}{!readOnly && !isStreaming && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>{hasFileTool && <button onClick={() => onSuggestion('Open file for me')} style={chipStyle(false)}>Open file for me</button>}{verballyText.length > 120 && onVerbally && <button onClick={() => onVerbally(verballyText)} style={chipStyle(isSpeaking ?? false)} disabled={isVerballyLoading}>{isVerballyLoading ? 'Preparing…' : isSpeaking ? <SpeakingWave /> : 'Voice Memo'}</button>}</div>}{isStreaming && msg.blocks.length === 0 && <span style={{ fontSize: 13, color: 'var(--color-text-secondary)', animation: 'blink 1s step-end infinite' }}>▌</span>}</TurnCopyOverlay>;
}

export interface CodingAssistantHandle {
  injectProactiveMessage: (message: string, collectContext: () => Promise<string>, extraBlocks?: UIBlock[], replaceId?: string) => void;
  showPendingProactive: (message: string) => string;
  notifyEditorActivity: () => void;
  focus: () => void;
}
interface CodingAssistantProps { workspacePath: string | null; activeFilePath: string | null; onWorkspaceOpen: (path: string) => void; provider: Provider; model: string; setProvider: (id: string) => void; setModel: (id: string) => void; getEditorContext?: () => string | null; runCommandInTerminal?: (cmd: string) => void; contextNodes: FileNode[]; onRemoveContextNode: (path: string) => void; onClearContextNodes: () => void; onNavigateToLine?: (filePath: string, line: number, endLine?: number, startCol?: number, endCol?: number) => void; onOpenNode?: (nodeName: string, nodeId?: string) => void; activeSystemNode?: string | null; graph: SystemGraph; onOpenIogram: () => void; onUserTyping?: () => void; onMessageSent?: () => void; onAssistantBusyChange?: (busy: boolean) => void; onWatchTrigger?: () => void; onAssistantReply?: (text: string, hadToolUse: boolean) => void; onFileTreeRefresh?: () => void; /** Called after the saved conversation list changes (save, delete, clear). */ onConversationsRefresh?: () => void; onSummaryRequest?: (filePath: string) => void; commitDiffContext?: { shortHash: string; content: string } | null; onClearCommitDiffContext?: () => void; /** When true, disables the input area for the duration of a live meeting. */ meetingActive?: boolean;
  /** Starts a live meeting session, optionally with prior conversation context. */
  onMeetingStart?: (context?: string) => void;
  /** Error from the live meeting hook (e.g. wrong provider, mic denied). */
  meetingError?: string | null;
}

export const CodingAssistant = forwardRef<CodingAssistantHandle, CodingAssistantProps>(function CodingAssistant({ workspacePath, activeFilePath, onWorkspaceOpen, provider, model, setProvider, setModel, getEditorContext, runCommandInTerminal, contextNodes, onRemoveContextNode, onClearContextNodes, onNavigateToLine, onOpenNode, activeSystemNode, graph, onOpenIogram, onUserTyping, onMessageSent, onAssistantBusyChange, onWatchTrigger, onAssistantReply, onFileTreeRefresh, onConversationsRefresh, onSummaryRequest, commitDiffContext, onClearCommitDiffContext, meetingActive, onMeetingStart, meetingError }, ref) {
  const [ttsProvider] = useSetting('voice.ttsProvider');
  const speechOption = SPEECH_OPTIONS.find(o => o.id === ttsProvider) ?? SPEECH_OPTIONS[0];

  const [redactSecretsEnabled] = useSetting('privacy.redactSecrets');
  const { uiMessages, history, activeConversationId, activeSummary, activeIcon, liveSubagents, subagentUpdatedAt, applySubagentUpdate, isLoading, isWatching, conversationPersistenceError, canRetryConversationSave, conversationSaveRevision, sendMessage, queue, enqueueMessage, removeQueuedMessage, resumeQueue, enqueueEventContext, stopExecution, clearMessages, sendApproval, sendWebApproval, injectProactiveMessage, showPendingProactive, markAcknowledged, notifyEditorActivity, loadConversation, retryConversationSave, clearAllConversations } = useCodingAssistant(provider, model, workspacePath, onNavigateToLine, onWatchTrigger, onAssistantReply, onFileTreeRefresh, onSummaryRequest, redactSecretsEnabled, !!meetingActive);
  const isLoadingRef = useRef(isLoading);
  isLoadingRef.current = isLoading;
  const handleEditReverted = useCallback((path: string) => {
    onFileTreeRefresh?.();
    enqueueEventContext({
      id: crypto.randomUUID(),
      type: 'edit_reverted',
      source: 'revert_button',
      timestamp: Date.now(),
      summary: `The user reverted your edit to ${path}. The file is back to its contents from before that edit.`,
      state: 'cancelled',
      sideEffects: false,
      guidance: 'Do not assume the edit is still applied. Read the file again before changing it.',
    });
  }, [onFileTreeRefresh, enqueueEventContext]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => ({ injectProactiveMessage, showPendingProactive, notifyEditorActivity, focus: () => textareaRef.current?.focus() }), [injectProactiveMessage, showPendingProactive, notifyEditorActivity]);
  const [input, setInput] = useState(''); const [isTutorMode, setIsTutorMode] = useSetting('assistant.mentorMode'); const [providerStatus, setProviderStatus] = useState<Record<string, boolean>>({}); const [showHelp, setShowHelp] = useState(false); const apiConfigured = providerStatus[provider.id] ?? null; const [wsInput, setWsInput] = useState(''); const [wsOpening, setWsOpening] = useState(false); const [wsError, setWsError] = useState<string | null>(null); const scrollRef = useRef<HTMLDivElement>(null);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pastConversations, setPastConversations] = useState<ConversationRecord[]>([]);
  const [showConversations, setShowConversations] = useState(false);
  const [viewingSubagentId, setViewingSubagentId] = useState<string | null>(null);
  const [fetchedSubagent, setFetchedSubagent] = useState<ConversationRecord | null>(null);
  const [pendingReveal, setPendingReveal] = useState<{ toolCallId: string; targetConversationId: string; key: number } | null>(null);
  const [highlightedToolCallId, setHighlightedToolCallId] = useState<string | null>(null);
  const [revealToast, setRevealToast] = useState<string | null>(null);
  const [claudeIdDialogTarget, setClaudeIdDialogTarget] = useState<{ sessionId: string; provider: ExternalSessionProvider; summary?: string } | null>(null);
  const [syncingClaudeSubagent, setSyncingClaudeSubagent] = useState(false);
  const subagentFetchTokenRef = useRef(0);
  const [iogramCollapsed, setIogramCollapsed] = useState(true);
  const [conversationLoadError, setConversationLoadError] = useState<string | null>(null);
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [verballyLoadingId, setVerballyLoadingId] = useState<string | null>(null);
  const [verballyError, setVerballyError] = useState<string | null>(null);
  const [meetingDialog, setMeetingDialog] = useState<
    | { type: 'key-required' }
    | { type: 'confirm-gemini'; onConfirm: () => void }
    | null
  >(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const prevIsLoadingRef = useRef(false);
  // Ref mirrors: transcribeAndSend is a useCallback whose deps don't include these
  // state values, so refs give it non-stale access without widening the dep array.
  const pastConversationsRef = useRef<ConversationRecord[]>([]);
  const conversationLoadErrorRef = useRef<string | null>(null);
  const conversationsLoadingRef = useRef(true);
  // State (not ref) so handleSend can gate on it synchronously in the render closure.
  const [conversationsLoading, setConversationsLoading] = useState(true);
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const refreshConversations = async (ws: string) => {
    try {
      const convs = await fetchConversations(ws, redactSecretsEnabled);
      pastConversationsRef.current = convs;
      setPastConversations(convs);
      conversationLoadErrorRef.current = null;
      setConversationLoadError(null);
      onConversationsRefresh?.();
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Failed to load conversations';
      conversationLoadErrorRef.current = msg;
      setConversationLoadError(msg);
    } finally {
      conversationsLoadingRef.current = false;
      setConversationsLoading(false);
    }
  };
  useEffect(() => {
    if (prevIsLoadingRef.current && !isLoading) textareaRef.current?.focus();
    prevIsLoadingRef.current = isLoading;
    onAssistantBusyChange?.(isLoading);
  }, [isLoading, onAssistantBusyChange]);
  // Fetch past conversations on mount and whenever the workspace changes
  useEffect(() => {
    if (!workspacePath) {
      pastConversationsRef.current = [];
      setPastConversations([]);
      conversationLoadErrorRef.current = null;
      setConversationLoadError(null);
      conversationsLoadingRef.current = false;
      setConversationsLoading(false);
      return;
    }
    conversationsLoadingRef.current = true;
    setConversationsLoading(true);
    conversationLoadErrorRef.current = null;
    setConversationLoadError(null);
    refreshConversations(workspacePath);
  }, [workspacePath]);
  // Refresh only after persistence succeeds, so a fast response cannot race
  // the list request ahead of the save.
  useEffect(() => {
    if (workspacePath && conversationSaveRevision > 0) refreshConversations(workspacePath);
  }, [workspacePath, conversationSaveRevision]);
  useEffect(() => { fetch(`${API_BASE}/api/agent/status`, { method: 'GET' }).then(r => r.json()).then(data => setProviderStatus(data.providers ?? { anthropic: data.configured })).catch(() => setProviderStatus({})); }, []);
  const handleSetWorkspace = async () => { if (!wsInput.trim()) return; setWsOpening(true); setWsError(null); try { const result = await openWorkspace(wsInput.trim()); if (result.path) { onWorkspaceOpen(result.path); setWsInput(''); } } catch (err) { setWsError(err instanceof Error ? err.message : 'Failed to open folder'); } finally { setWsOpening(false); } };
  // Follow new parent messages, but not while a subagent's conversation is on screen.
  // viewingSubagentId is left out of the deps on purpose: returning to the parent should
  // restore its saved position (below), not jump to the bottom.
  // Chat | Agents toggle above the parent conversation, shown once it has subagents.
  const [chatView, setChatView] = useState<'chat' | 'agents'>('chat');
  const agentsViewActive = chatView === 'agents' && !showConversations && !viewingSubagentId;
  useEffect(() => { if (!showConversations && !viewingSubagentId && !agentsViewActive && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; }, [uiMessages, showConversations]);

  // Each view (parent chat, each subagent) keeps its own scroll position, so going back to the
  // parent returns to where you were instead of wherever the shorter subagent view left it.
  const scrollViewKey = showConversations ? '__conversations__' : (viewingSubagentId ?? `${agentsViewActive ? 'agents' : 'root'}:${activeConversationId ?? ''}`);
  const handleChatScroll = useViewScrollMemory(scrollRef, scrollViewKey, {
    enabled: !showConversations,
    startAtBottom: viewingSubagentId !== null,
  });
  useEffect(() => { if (meetingActive) setShowConversations(false); }, [meetingActive]);
  const handleAttachFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttachmentError(null);
    const room = MAX_ATTACHMENTS - attachments.length;
    const picked = Array.from(files);
    if (picked.length > room) setAttachmentError(`Up to ${MAX_ATTACHMENTS} files can be attached to one message.`);
    const results = await Promise.allSettled(picked.slice(0, Math.max(0, room)).map(readAttachment));
    const added = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) setAttachmentError(failed.reason instanceof Error ? failed.reason.message : String(failed.reason));
    if (added.length > 0) setAttachments(prev => [...prev, ...added]);
  };
  const queueing = isLoading || queue.items.length > 0;
  const submitMessage = (text: string) => {
    if ((!text && !attachments.length) || conversationsLoading || meetingActive) return false;
    const fresh = showConversations && !queueing;
    if (fresh) clearMessages();
    const paths = contextNodes.map(n => workspacePath && n.path.startsWith(workspacePath + '/')
      ? n.path.slice(workspacePath.length + 1) : n.path);
    enqueueMessage(text, activeFilePath, getEditorContext?.() ?? null, paths.length ? paths : undefined,
      isTutorMode, fresh, commitDiffContext?.content, attachments.length ? attachments : undefined);
    setShowConversations(false);
    setInput('');
    setAttachments([]);
    setAttachmentError(null);
    onClearContextNodes();
    onClearCommitDiffContext?.();
    onMessageSent?.();
    return true;
  };
  const submitMessageRef = useRef(submitMessage);
  submitMessageRef.current = submitMessage;

  // Wake-up timers from the agent's set_timer tool fire as a message into their own conversation.
  const { timers: activeTimers, now: timerNow, cancelTimer } = useConversationTimers({
    activeConversationId,
    workspacePath,
    paused: !!meetingActive,
    onFire: timer => {
      enqueueMessage(`Timer fired (${formatTimerDuration(timer.seconds)}): ${timer.note}`, activeFilePath, null, undefined, isTutorMode);
    },
  });

  // Parallel subagents outlive the parent's turn; when ones it didn't collect finish, the
  // server's notice wakes it with a message, queued like a timer.
  useBackgroundSubagents({
    conversationId: activeConversationId,
    workspacePath,
    enabled: !meetingActive,
    onUpdate: applySubagentUpdate,
    onFinished: message => enqueueMessage(message, activeFilePath, null, undefined, isTutorMode),
  });
  const subagentActivityOf = useCallback((subagentId: string) => (
    liveSubagents[subagentId]?.status === 'running' ? { lastUpdateAt: subagentUpdatedAt[subagentId] ?? 0 } : null
  ), [liveSubagents, subagentUpdatedAt]);
  const backgroundSubagents = isLoading ? [] : Object.values(liveSubagents)
    .filter(record => record.status === 'running' && record.rootId === activeConversationId);
  const [stoppingSubagents, setStoppingSubagents] = useState(false);
  const handleStopSubagents = async () => {
    setStoppingSubagents(true);
    try { await stopBackgroundSubagents(activeConversationId); } catch { /* the bar stays so the user can retry */ }
    setStoppingSubagents(false);
  };

  const handleSend = () => {
    submitMessage(input.trim());
  };
  // Merge persisted conversations, live streaming subagents, and the active root conversation
  // so both the folded chat menu and ancestry breadcrumbs stay live and consistent.
  const mergedConversations = useMemo(() => {
    const map = new Map<string, ConversationRecord>();
    for (const c of pastConversations) map.set(c.id, c);
    if (uiMessages.length > 0) {
      const existingActive = map.get(activeConversationId);
      if (!existingActive) {
        map.set(activeConversationId, {
          id: activeConversationId,
          timestamp: uiMessages[0]?.timestamp ?? Date.now(),
          history,
          uiMessages,
          summary: activeSummary ?? 'Current chat',
          ...(activeIcon ? { icon: activeIcon } : {}),
        });
      } else if ((activeSummary && !existingActive.summary) || (activeIcon && !existingActive.icon)) {
        map.set(activeConversationId, {
          ...existingActive,
          ...(activeSummary && !existingActive.summary ? { summary: activeSummary } : {}),
          ...(activeIcon && !existingActive.icon ? { icon: activeIcon } : {}),
        });
      }
    }
    for (const sub of Object.values(liveSubagents)) {
      map.set(sub.id, sub);
    }
    if (fetchedSubagent) {
      const existing = map.get(fetchedSubagent.id);
      const isLiveRunning = liveSubagents[fetchedSubagent.id]?.status === 'running';
      if (
        !existing
        || (!isLiveRunning && (
          Math.max(fetchedSubagent.claudeSyncedAt ?? 0, fetchedSubagent.antigravitySyncedAt ?? 0)
            > Math.max(existing.claudeSyncedAt ?? 0, existing.antigravitySyncedAt ?? 0)
          || fetchedSubagent.timestamp >= existing.timestamp
          || fetchedSubagent.history.length > existing.history.length
        ))
      ) {
        map.set(fetchedSubagent.id, fetchedSubagent);
      }
    }
    return Array.from(map.values());
  }, [pastConversations, liveSubagents, uiMessages, history, activeConversationId, activeSummary, activeIcon, fetchedSubagent]);

  const externalSubagentProviders = useMemo(() => {
    const map = new Map<string, ExternalSessionProvider>();
    for (const conv of mergedConversations) {
      if (isClaudeCodeConversation(conv)) map.set(conv.id, 'claude-code');
      else if (isAntigravityConversation(conv)) map.set(conv.id, 'antigravity');
    }
    return map;
  }, [mergedConversations]);

  const subagentIdsByToolCall = useMemo(() => {
    const map = new Map<string, string>();
    for (const conv of mergedConversations) {
      if (conv.forkToolCallId) map.set(conv.forkToolCallId, conv.id);
    }
    return map;
  }, [mergedConversations]);

  const conversationTree = useMemo(
    () => buildConversationTreeIndex(mergedConversations),
    [mergedConversations],
  );
  const hasLiveSubagents = Object.keys(liveSubagents).length > 0;
  const rootConversationCount = useMemo(
    () => (hasLiveSubagents ? conversationTree.roots.length : pastConversations.filter(c => !c.parentId).length),
    [hasLiveSubagents, conversationTree.roots.length, pastConversations],
  );
  const viewingSubagent = viewingSubagentId ? (conversationTree.byId.get(viewingSubagentId) ?? null) : null;
  const subagentCount = useMemo(() => {
    let count = 0;
    const queue = [activeConversationId];
    for (let i = 0; i < queue.length; i++) {
      for (const child of conversationTree.childrenByParent.get(queue[i]) ?? []) {
        count++;
        queue.push(child.id);
      }
    }
    return count;
  }, [conversationTree, activeConversationId]);
  useEffect(() => { if (subagentCount === 0) setChatView('chat'); }, [subagentCount]);
  const viewingAncestry = useMemo(
    () => (viewingSubagent ? getConversationAncestry(viewingSubagent.id, conversationTree.byId) : []),
    [viewingSubagent, conversationTree.byId],
  );

  // Clear subagent inspector when switching workspaces.
  useEffect(() => {
    subagentFetchTokenRef.current += 1;
    setViewingSubagentId(null);
    setFetchedSubagent(null);
    setClaudeIdDialogTarget(null);
  }, [workspacePath]);

  const syncViewingClaudeSubagent = useCallback(async (subagentId: string) => {
    if (!workspacePath) return;
    const token = ++subagentFetchTokenRef.current;
    setSyncingClaudeSubagent(true);
    try {
      const rec = await fetchConversationById(workspacePath, subagentId, redactSecretsEnabled);
      if (subagentFetchTokenRef.current !== token) return;
      setFetchedSubagent(rec);
      setPastConversations(prev => {
        const idx = prev.findIndex(c => c.id === rec.id);
        if (idx === -1) return prev;
        const next = [...prev];
        next[idx] = rec;
        pastConversationsRef.current = next;
        return next;
      });
    } catch {
      // ignore if not persisted yet
    } finally {
      if (subagentFetchTokenRef.current === token) setSyncingClaudeSubagent(false);
    }
  }, [workspacePath, redactSecretsEnabled]);

  const isViewingSubagentLiveRunning = Boolean(
    viewingSubagent && liveSubagents[viewingSubagent.id]?.status === 'running',
  );

  // Automatically pick up external turns when the user resumes a Claude Code or Antigravity CLI session in console/terminal and returns to Iodine.
  useEffect(() => {
    if (!workspacePath) return;
    const handleReturnFocus = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      if (viewingSubagent && externalSessionIdOf(viewingSubagent) && !isViewingSubagentLiveRunning) {
        void syncViewingClaudeSubagent(viewingSubagent.id);
      } else if (showConversations && externalSubagentProviders.size > 0) {
        void fetchConversations(workspacePath, redactSecretsEnabled)
          .then(list => {
            pastConversationsRef.current = list;
            setPastConversations(list);
          })
          .catch(() => { /* ignore */ });
      }
    };
    window.addEventListener('focus', handleReturnFocus);
    document.addEventListener('visibilitychange', handleReturnFocus);
    return () => {
      window.removeEventListener('focus', handleReturnFocus);
      document.removeEventListener('visibilitychange', handleReturnFocus);
    };
  }, [workspacePath, viewingSubagent, isViewingSubagentLiveRunning, showConversations, externalSubagentProviders.size, redactSecretsEnabled, syncViewingClaudeSubagent]);

  const handleOpenSubagentById = useCallback((subagentId: string) => {
    if (meetingActive) return;
    setShowConversations(false);
    setViewingSubagentId(subagentId);
    setFetchedSubagent(prev => (prev?.id === subagentId ? prev : null));
    const existing = conversationTree.byId.get(subagentId);
    const isLiveRunning = liveSubagents[subagentId]?.status === 'running';
    if ((!existing || ((isClaudeCodeConversation(existing) || isAntigravityConversation(existing)) && !isLiveRunning)) && workspacePath) {
      void syncViewingClaudeSubagent(subagentId);
    }
  }, [meetingActive, conversationTree.byId, liveSubagents, workspacePath, syncViewingClaudeSubagent]);

  // Listen for Diff Mode attribution chip clicks to open the right chat/subagent and scroll to the tool call.
  useEffect(() => {
    const onRevealToolCall = (event: Event) => {
      if (meetingActive) return;
      const detail = (event as CustomEvent<{ conversationId?: string; rootConversationId?: string; toolCallId?: string }>).detail;
      if (!detail?.conversationId || !detail?.toolCallId) return;

      const targetConvId = detail.conversationId;
      const targetRootId = detail.rootConversationId || targetConvId;
      const toolCallId = detail.toolCallId;

      setRevealToast(null);
      setChatView('chat');
      setShowConversations(false);

      const queueReveal = () => {
        setPendingReveal({ toolCallId, targetConversationId: targetConvId, key: Date.now() });
      };

      // Case 1: Active root conversation itself.
      if (targetRootId === activeConversationId && targetConvId === activeConversationId) {
        setViewingSubagentId(null);
        setFetchedSubagent(null);
        queueReveal();
        return;
      }

      // Case 2: Subagent of the active conversation.
      if (targetRootId === activeConversationId || conversationTree.byId.get(targetConvId)?.rootId === activeConversationId) {
        handleOpenSubagentById(targetConvId);
        queueReveal();
        return;
      }

      // Case 3: Different saved root conversation (and optionally a subagent inside it).
      void (async () => {
        const localRoot = pastConversationsRef.current.find(c => c.id === targetRootId)
          ?? conversationTree.byId.get(targetRootId)
          ?? null;
        let rootRec: ConversationRecord | null = localRoot;
        if (!rootRec && workspacePath) {
          try {
            rootRec = await fetchConversationById(workspacePath, targetRootId, redactSecretsEnabled);
          } catch {
            rootRec = null;
          }
        }
        if (rootRec) {
          loadConversation(rootRec);
        }
        if (targetConvId !== targetRootId) {
          handleOpenSubagentById(targetConvId);
        } else {
          setViewingSubagentId(null);
          setFetchedSubagent(null);
        }
        queueReveal();
      })();
    };

    window.addEventListener('iodine:reveal-tool-call', onRevealToolCall);
    return () => window.removeEventListener('iodine:reveal-tool-call', onRevealToolCall);
  }, [meetingActive, activeConversationId, conversationTree.byId, handleOpenSubagentById, workspacePath, redactSecretsEnabled, loadConversation]);

  // Once the target conversation or subagent has rendered, scroll to the tool block and flash a 2s highlight.
  useEffect(() => {
    if (!pendingReveal) return;
    const isTargetVisible = pendingReveal.targetConversationId === activeConversationId
      ? (!viewingSubagentId && !showConversations)
      : (viewingSubagent?.id === pendingReveal.targetConversationId && !syncingClaudeSubagent);

    if (!isTargetVisible) return;

    const frame = requestAnimationFrame(() => {
      const container = scrollRef.current;
      if (!container) return;
      const target = [...container.querySelectorAll<HTMLElement>('[data-tool-call-id]')]
        .find(el => el.dataset.toolCallId === pendingReveal.toolCallId);
      if (target) {
        target.scrollIntoView({ block: 'center' });
        setHighlightedToolCallId(pendingReveal.toolCallId);
      } else {
        setRevealToast('That tool call is no longer in the conversation');
      }
      setPendingReveal(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingReveal, activeConversationId, viewingSubagentId, viewingSubagent, showConversations, syncingClaudeSubagent, uiMessages]);

  useEffect(() => {
    if (!highlightedToolCallId) return;
    const timer = setTimeout(() => setHighlightedToolCallId(null), 2000);
    return () => clearTimeout(timer);
  }, [highlightedToolCallId]);

  useEffect(() => {
    if (!revealToast) return;
    const timer = setTimeout(() => setRevealToast(null), 3500);
    return () => clearTimeout(timer);
  }, [revealToast]);

  const handleDeleteConversation = async (id: string) => {
    if (!workspacePath) return;
    if (id === activeConversationId) {
      clearMessages();
    }
    await apiDeleteConversation(workspacePath, id);
    if (viewingSubagentId === id) {
      setViewingSubagentId(null);
      setFetchedSubagent(null);
    }
    const updated = await fetchConversations(workspacePath, redactSecretsEnabled);
    setPastConversations(updated);
    pastConversationsRef.current = updated;
    onConversationsRefresh?.();
  };

  const handleClearAll = async () => {
    try {
      clearMessages();
      await clearAllConversations();
      pastConversationsRef.current = [];
      setPastConversations([]);
      setShowConversations(false);
      setViewingSubagentId(null);
      setFetchedSubagent(null);
      onConversationsRefresh?.();
    } catch {
      // The hook exposes the persistence error without discarding the list.
    }
  };
  const handleLoadConversation = (conv: ConversationRecord) => {
    if (meetingActive) return;
    subagentFetchTokenRef.current += 1;
    if (conv.parentId) {
      setViewingSubagentId(conv.id);
      setFetchedSubagent(prev => (prev?.id === conv.id ? prev : null));
      setShowConversations(false);
      if ((isClaudeCodeConversation(conv) || isAntigravityConversation(conv)) && liveSubagents[conv.id]?.status !== 'running' && workspacePath) {
        void syncViewingClaudeSubagent(conv.id);
      }
      return;
    }
    setViewingSubagentId(null);
    setFetchedSubagent(null);
    if (conv.id !== activeConversationId) {
      loadConversation(conv);
    }
    setShowConversations(false);
  };
  const handleSuggestion = (text: string) => { setInput(text); onUserTyping?.(); };
  // Acknowledge goes through the normal send path so pending proactive context is flushed with it.
  const handleAcknowledge = (msgId: string) => {
    if (isLoading || conversationsLoading || meetingActive) return;
    markAcknowledged(msgId);
    const editorContext = getEditorContext?.() ?? null;
    sendMessage('Acknowledged', activeFilePath, editorContext, undefined, isTutorMode);
    onMessageSent?.();
  };
  const handleVerbally = (msgId: string, text: string) => {
    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; }
    if (speakingMsgId === msgId) { setSpeakingMsgId(null); return; }
    setVerballyError(null);
    setVerballyLoadingId(msgId);
    fetch(`${API_BASE}/api/tts/verbally`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, provider: speechOption.id, chatProvider: provider.id, chatModel: model }),
    })
      .then(async r => {
        if (!r.ok) {
          const body = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
          throw new Error(body.error ?? `HTTP ${r.status}`);
        }
        return r.blob();
      })
      .then(blob => {
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audioRef.current = audio;
        setVerballyLoadingId(null);
        setSpeakingMsgId(msgId);
        audio.play();
        audio.onended = () => { setSpeakingMsgId(null); URL.revokeObjectURL(url); };
      })
      .catch(err => {
        console.error('[Verbally]', err);
        setVerballyError(String(err.message ?? err));
        setVerballyLoadingId(null);
        setSpeakingMsgId(null);
      });
  };
  const stopRecording = useCallback(() => {
    if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
    if (mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop();
  }, []);

  // Voice Memo belongs to Mentor mode: leaving it stops playback.
  useEffect(() => {
    if (isTutorMode) return;
    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; setSpeakingMsgId(null); }
  }, [isTutorMode]);

  const transcribeAndSend = useCallback(async (blob: Blob, mimeType: string) => {
    setIsTranscribing(true);
    try {
      const arrayBuffer = await blob.arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
      const audioBase64 = btoa(binary);
      const r = await fetch(`${API_BASE}/api/stt/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBase64, mimeType, provider: speechOption.id }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
        throw new Error(body.error ?? `HTTP ${r.status}`);
      }
      const { text } = await r.json() as { text: string };
      if (text?.trim()) submitMessageRef.current(text.trim());
    } catch (err) {
      console.error('[STT]', err);
    } finally {
      setIsTranscribing(false);
    }
  }, [speechOption.id]);

  const startRecording = useCallback(async () => {
    const wasSpeaking = Boolean(audioRef.current);
    // Stop any playing audio before recording so the mic doesn't pick it up.
    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; setSpeakingMsgId(null); }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (isLoadingRef.current) stopExecution('microphone');
      else if (wasSpeaking) enqueueEventContext({
        id: crypto.randomUUID(),
        type: 'user_interrupted',
        source: 'microphone',
        timestamp: Date.now(),
        summary: 'The user interrupted the previous response using the microphone.',
        state: 'paused',
        guidance: 'Acknowledge the interruption naturally and address the new message directly. Resume, adapt, or abandon the prior task based on the user’s intent.',
      });
      recordingStreamRef.current = stream;
      const recorder = new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];

      // Silence detection
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);

      const checkSilence = () => {
        if (mediaRecorderRef.current?.state !== 'recording') return;
        analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) sumSq += (data[i] - 128) ** 2;
        const rms = Math.sqrt(sumSq / data.length);
        if (rms < 5) {
          if (!silenceTimerRef.current) silenceTimerRef.current = setTimeout(() => stopRecording(), 1500);
        } else {
          if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
        }
        requestAnimationFrame(checkSilence);
      };

      recorder.ondataavailable = e => { if (e.data.size > 0) audioChunksRef.current.push(e.data); };
      recorder.onstop = () => {
        ctx.close();
        stream.getTracks().forEach(t => t.stop());
        recordingStreamRef.current = null;
        setIsRecording(false);
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType });
        void transcribeAndSend(blob, recorder.mimeType);
      };

      recorder.start(200);
      setIsRecording(true);
      requestAnimationFrame(checkSilence);
    } catch (err) {
      console.error('[STT] mic error', err);
    }
  }, [stopRecording, transcribeAndSend, enqueueEventContext, stopExecution]);

  useEffect(() => () => {
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
    if (mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop();
    recordingStreamRef.current?.getTracks().forEach(t => t.stop());
  }, []);

  const hasDraft = input.trim().length > 0 || attachments.length > 0;
  const sendDisabled = !hasDraft || conversationsLoading || !!meetingActive;
  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } };
  return <div className={isWatching ? 'assistant-panel assistant-panel-attention' : 'assistant-panel'} style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}><style>{`@keyframes shimmer-sweep { 0% { background-position: 200% center; } 100% { background-position: -200% center; } } @keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0; } } @keyframes wave-bar { from { height: 2px; } to { height: 11px; } } .wave-bar { animation: wave-bar 0.65s ease-in-out infinite alternate; } @keyframes watching-pulse { 0%, 100% { opacity: .4; transform: scale(.8); } 50% { opacity: 1; transform: scale(1.15); } } @keyframes assistant-attention { 0%, 100% { box-shadow: inset 0 0 0 1px #e7c54770, 0 0 0 0 #e7c54700, 0 0 10px #e7c54745; } 50% { box-shadow: inset 0 0 0 2px #e7c547, 0 0 0 7px #e7c54735, 0 0 30px #e7c547aa; } } .assistant-panel-attention { animation: assistant-attention 1.15s ease-in-out infinite; } @keyframes ack-pulse { 0%, 100% { box-shadow: 0 0 0 0 #e7c54700, 0 0 6px #e7c54760; } 50% { box-shadow: 0 0 0 4px #e7c54740, 0 0 18px #e7c547cc; } } .ack-pulse { animation: ack-pulse 1.15s ease-in-out infinite; } @media (prefers-reduced-motion: reduce) { .ack-pulse { animation: none; box-shadow: 0 0 10px #e7c547aa; } } .watching-dot { display:inline-block; width:10px; height:10px; border-radius:50%; background:#e7c547; box-shadow:0 0 0 3px #e7c54745, 0 0 14px #e7c547; animation:watching-pulse .7s ease-in-out infinite; flex-shrink:0; } .watching-alert { color:#e7c547; font-weight:700; font-style:normal; text-shadow:0 0 8px #e7c54780; } .conversations-toggle { display:inline-flex; align-items:center; gap:4px; background:var(--tone-neutral-bg); color:var(--tone-neutral-fg); border:none; border-radius:var(--radius-pill); padding:2px 8px; font-size:10px; font-weight:500; cursor:pointer; flex-shrink:0; transition:background-color var(--transition-fast), color var(--transition-fast), box-shadow var(--transition-fast); } .conversations-toggle:hover { background:color-mix(in srgb, var(--tone-neutral-bg) 82%, var(--tone-neutral-fg)); } .conversations-toggle[aria-pressed='true'] { background:var(--tone-accent-bg); color:var(--tone-accent-fg); font-weight:600; } .conversations-toggle[aria-pressed='true']:hover { background:color-mix(in srgb, var(--tone-accent-bg) 86%, var(--tone-accent-fg)); } .conversations-toggle:focus-visible { outline:none; box-shadow:var(--focus-ring); } .conversations-count { background:color-mix(in srgb, currentColor 15%, transparent); color:inherit; border-radius:var(--radius-pill); padding:0 5px; font-size:10px; font-weight:600; line-height:15px; } .provider-logo { width: 14px; height: 14px; flex-shrink: 0; display: block; object-fit: contain; transition: filter var(--transition-fast), opacity var(--transition-fast); } .provider-logo--anthropic { filter: grayscale(1) brightness(1.05); opacity: 0.68; } .provider-logo--google { filter: grayscale(1) brightness(0.88); opacity: 0.72; } .provider-logo--openai { filter: invert(1); opacity: 0.68; } :root[data-theme='light'] .provider-logo--anthropic { filter: saturate(0.65); opacity: 0.85; } :root[data-theme='light'] .provider-logo--google { filter: saturate(0.72) contrast(0.95); opacity: 0.88; } :root[data-theme='light'] .provider-logo--openai { filter: none; opacity: 0.68; } .md-body { font-size:13px; color:var(--color-text-primary); line-height:1.6; word-break:break-word; margin-bottom:4px; } .md-body > *:first-child { margin-top:0; } .md-body > *:last-child { margin-bottom:0; } .md-body h1,.md-body h2,.md-body h3,.md-body h4 { font-weight:600; margin:10px 0 4px; } .md-body h1 { font-size:16px; } .md-body h2 { font-size:14px; } .md-body h3,.md-body h4 { font-size:13px; } .md-body p { margin:4px 0; } .md-body ul,.md-body ol { margin:4px 0; padding-left:18px; } .md-body li { margin:2px 0; } .md-body strong { font-weight:600; } .md-body em { font-style:italic; } .md-body blockquote { border-left:3px solid var(--color-border); margin:6px 0; padding:2px 10px; color:var(--color-text-secondary); } .md-body hr { border:none; border-top:1px solid var(--color-border); margin:8px 0; } .md-body a { color:#4fc1ff; text-decoration:underline; } .md-body table { border-collapse:collapse; font-size:12px; margin:6px 0; width:100%; } .md-body th,.md-body td { border:1px solid var(--color-border); padding:4px 8px; text-align:left; } .md-body th { background:#ffffff0a; font-weight:600; } .md-pre { background:var(--color-bg-editor); border:1px solid var(--color-border); border-radius:5px; padding:8px 10px; overflow-x:auto; margin:6px 0; font-size:12px; font-family:monospace; white-space:pre; } .md-code-inline { background:#ffffff12; border-radius:5px; padding:1px 4px; font-size:12px; font-family:monospace; }`}</style>
      <div style={{ display: 'flex', alignItems: 'center', padding: '0 10px', borderBottom: showHelp ? 'none' : '1px solid var(--color-border)', flexShrink: 0, gap: 6, height: 36 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
          {PROVIDER_ICONS[provider.id] && <img src={PROVIDER_ICONS[provider.id]} alt="" aria-hidden="true" className={`provider-logo provider-logo--${provider.id}`} />}
          {PROVIDERS.length === 1 ? <span style={{ fontSize: 11, color: 'var(--color-text-secondary)', flexShrink: 0 }}>{provider.label}</span> : <select value={provider.id} onChange={e => setProvider(e.target.value)} style={{ background: 'var(--color-bg-sidebar)', border: '1px solid var(--color-border)', borderRadius: 6, color: 'var(--color-text-primary)', fontSize: 11, padding: '2px 6px', cursor: 'pointer' }}>{PROVIDERS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}</select>}
        </div>
        <select value={model} onChange={e => setModel(e.target.value)} style={{ flex: 1, minWidth: 0, background: 'var(--color-bg-sidebar)', border: '1px solid var(--color-border)', borderRadius: 6, color: 'var(--color-text-primary)', fontSize: 11, padding: '2px 6px', cursor: 'pointer' }}>{provider.id === 'openai' && <option value="dynamic">✦ Dynamic</option>}{provider.models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}</select>
        <button onClick={() => setShowHelp(v => !v)} title="API key setup" style={{ width: 18, height: 18, borderRadius: '50%', border: '1px solid var(--color-border)', background: showHelp ? 'var(--color-bg-hover)' : 'none', color: 'var(--color-text-secondary)', fontSize: 11, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, fontWeight: 600, lineHeight: 1 }}>?</button>
        {rootConversationCount > 0 && !meetingActive && <button type="button" className="conversations-toggle" aria-pressed={showConversations} onClick={() => setShowConversations(v => !v)} title="Browse past conversations">Conversations <span className="conversations-count">{rootConversationCount}</span></button>}
        {(uiMessages.length > 0 || viewingSubagent) && !meetingActive && <button onClick={() => { setViewingSubagentId(null); setFetchedSubagent(null); clearMessages(); setShowConversations(false); }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)', fontSize: 10, padding: '2px 4px', flexShrink: 0 }} title="Clear chat">✕</button>}
      </div>
      {showHelp && <div style={{ margin: 0, padding: '10px 12px', background: 'var(--color-bg-subtle)', borderBottom: '1px solid var(--color-border)', fontSize: 12, flexShrink: 0 }}><div style={{ fontWeight: 600, color: 'var(--color-text-primary)', marginBottom: 6 }}>{provider.setupTitle}</div><pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'inherit', color: 'var(--color-text-secondary)', fontSize: 12, lineHeight: 1.6 }}>{provider.setupInstructions}</pre></div>}
      {apiConfigured === false && <div style={{ margin: '8px 8px 0', padding: '8px 10px', background: 'var(--tone-error-bg)', border: 'none', borderRadius: 'var(--radius-sm)', color: 'var(--tone-error-fg)', fontSize: 12, flexShrink: 0 }}>No {provider.label} API key configured. Click <strong>?</strong> above for setup instructions.</div>}
      {apiConfigured === true && !workspacePath && <div style={{ margin: '8px 8px 0', padding: '8px 10px', background: 'var(--tone-warning-bg)', border: 'none', borderRadius: 'var(--radius-sm)', fontSize: 12, color: 'var(--tone-warning-fg)', flexShrink: 0 }}><div style={{ marginBottom: 6 }}>No workspace set. Enter an absolute path so the assistant can read and write files.</div><div style={{ display: 'flex', gap: 6 }}><input type="text" value={wsInput} onChange={e => setWsInput(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') handleSetWorkspace(); }} placeholder="/absolute/path/to/project" style={{ flex: 1, background: 'var(--color-bg-input)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', color: 'var(--color-text-primary)', padding: '4px 8px', fontSize: 12, outline: 'none' }} /><button onClick={handleSetWorkspace} disabled={wsOpening || !wsInput.trim()} style={{ background: 'var(--tone-primary-bg)', color: 'var(--tone-primary-fg)', border: 'none', borderRadius: 'var(--radius-pill)', padding: '4px 10px', fontSize: 12, fontWeight: 600, cursor: wsOpening || !wsInput.trim() ? 'default' : 'pointer', opacity: wsOpening || !wsInput.trim() ? .6 : 1 }}>{wsOpening ? '…' : 'Open'}</button></div>{wsError && <div style={{ marginTop: 4, color: 'var(--tone-error-fg)', fontSize: 11 }}>{wsError}</div>}</div>}
      {workspacePath && <div style={{ margin: '6px 8px 0', padding: '4px 8px', background: 'var(--color-bg-subtle)', border: '1px solid var(--color-border)', borderRadius: 6, fontSize: 11, color: 'var(--color-text-secondary)', flexShrink: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={workspacePath}>{workspacePath}</div>}
      {conversationLoadError && <div role="alert" style={{ margin: '6px 8px 0', padding: '6px 8px', background: 'var(--tone-error-bg)', border: 'none', borderRadius: 'var(--radius-sm)', color: 'var(--tone-error-fg)', fontSize: 11, flexShrink: 0 }}>Conversation history could not be loaded.</div>}
      {conversationPersistenceError && <div role="alert" style={{ margin: '6px 8px 0', padding: '6px 8px', display: 'flex', alignItems: 'center', gap: 8, background: 'var(--tone-error-bg)', border: 'none', borderRadius: 'var(--radius-sm)', color: 'var(--tone-error-fg)', fontSize: 11, flexShrink: 0 }}><span style={{ flex: 1 }}>Conversation history could not be saved or cleared.</span>{canRetryConversationSave && <button onClick={retryConversationSave} style={{ background: 'transparent', border: '1px solid var(--tone-error-fg)', borderRadius: 'var(--radius-pill)', color: 'var(--tone-error-fg)', cursor: 'pointer', fontSize: 10, padding: '2px 7px' }}>Retry</button>}</div>}
      {!showConversations && viewingSubagent && (
        <div style={{ flexShrink: 0 }}>
          <AncestryBreadcrumb
            chain={viewingAncestry}
            formatDate={formatConversationDate}
            onSelect={handleLoadConversation}
          />
          {(() => {
            const isClaude = isClaudeCodeConversation(viewingSubagent);
            const isAgy = isAntigravityConversation(viewingSubagent);
            const isExternal = isClaude || isAgy;
            const externalId = externalSessionIdOf(viewingSubagent);
            const externalProvider: ExternalSessionProvider = isAgy ? 'antigravity' : 'claude-code';
            const cliColor = isAgy ? 'var(--color-antigravity)' : 'var(--color-claude-code)';
            const cliBg = isAgy ? 'var(--color-antigravity-bg)' : 'var(--color-claude-code-bg)';
            const cliBorder = isAgy ? 'var(--color-antigravity-border)' : 'var(--color-claude-code-border)';
            const cliLabel = isAgy ? 'Antigravity CLI' : 'Claude Code';
            return (
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, padding: '5px 10px', background: 'var(--color-bg-subtler)', borderBottom: '1px solid var(--color-border)', borderLeft: isExternal ? `3px solid ${cliColor}` : undefined, fontSize: 10, color: 'var(--color-text-secondary)' }}>
                {isExternal ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px', borderRadius: 'var(--radius-pill)', background: cliBg, color: cliColor, fontWeight: 700 }}>
                    <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: cliColor }} />
                    {cliLabel}
                  </span>
                ) : (
                  <span style={{ padding: '1px 7px', borderRadius: 'var(--radius-pill)', background: 'var(--tone-accent-bg)', color: 'var(--tone-accent-fg)', fontWeight: 600 }}>Read-only subagent</span>
                )}
                {viewingSubagent.runtime && !isExternal && (
                  <span style={{ padding: '1px 7px', borderRadius: 'var(--radius-pill)', background: 'var(--tone-neutral-bg)', color: 'var(--tone-neutral-fg)' }}>{viewingSubagent.runtime}</span>
                )}
                {viewingSubagent.model && !isExternal && <span style={{ fontFamily: 'monospace' }}>{viewingSubagent.model}</span>}
                {viewingSubagent.status && (
                  <span style={{ color: viewingSubagent.status === 'running' ? 'var(--tone-warning-fg)' : viewingSubagent.status === 'error' || viewingSubagent.status === 'aborted' ? 'var(--tone-error-fg)' : isExternal ? cliColor : 'var(--tone-success-fg)', fontWeight: 600 }}>
                    {viewingSubagent.status}
                  </span>
                )}
                {viewingSubagent.taskUpdates && viewingSubagent.taskUpdates.length > 0 && (
                  <span>· {viewingSubagent.taskUpdates.length} task update{viewingSubagent.taskUpdates.length === 1 ? '' : 's'}</span>
                )}
                {isExternal && externalId && (
                  <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      onClick={() => void syncViewingClaudeSubagent(viewingSubagent.id)}
                      disabled={syncingClaudeSubagent || isViewingSubagentLiveRunning}
                      title={`Sync latest turns from ${cliLabel} session`}
                      style={{
                        padding: '2px 7px',
                        borderRadius: 4,
                        border: '1px solid var(--color-border)',
                        background: 'none',
                        color: 'var(--color-text-secondary)',
                        fontSize: 10,
                        cursor: syncingClaudeSubagent || isViewingSubagentLiveRunning ? 'default' : 'pointer',
                        opacity: syncingClaudeSubagent || isViewingSubagentLiveRunning ? 0.5 : 1,
                      }}
                    >
                      {syncingClaudeSubagent ? 'Syncing…' : '↻ Sync'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setClaudeIdDialogTarget({ sessionId: externalId, provider: externalProvider, summary: viewingSubagent.summary })}
                      title={`Get ${cliLabel} ID and resume command`}
                      style={{
                        padding: '2px 8px',
                        borderRadius: 4,
                        border: `1px solid ${cliBorder}`,
                        background: cliBg,
                        color: cliColor,
                        fontSize: 10,
                        fontWeight: 700,
                        letterSpacing: '0.04em',
                        cursor: 'pointer',
                      }}
                    >
                      GET ID
                    </button>
                  </div>
                )}
              </div>
            );
          })()}
          {viewingSubagent.forkContext && (
            <details style={{ padding: '5px 10px', background: 'var(--color-bg-subtle)', borderBottom: '1px solid var(--color-border)', fontSize: 11, color: 'var(--color-text-secondary)' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Pass-down context</summary>
              <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div><strong>Task:</strong> {viewingSubagent.forkContext.task}</div>
                {viewingSubagent.forkContext.relevantFiles && viewingSubagent.forkContext.relevantFiles.length > 0 && (
                  <div><strong>Relevant files:</strong> {viewingSubagent.forkContext.relevantFiles.join(', ')}</div>
                )}
                {viewingSubagent.forkContext.context && (
                  <div style={{ whiteSpace: 'pre-wrap' }}><strong>Context:</strong> {viewingSubagent.forkContext.context}</div>
                )}
              </div>
            </details>
          )}
        </div>
      )}
      {!showConversations && !viewingSubagent && subagentCount > 0 && (
        <div role="tablist" aria-label="Conversation view" style={{ display: 'flex', gap: 4, padding: '6px 10px', borderBottom: '1px solid var(--color-border)', flexShrink: 0 }}>
          {(['chat', 'agents'] as const).map(view => (
            <button
              key={view}
              type="button"
              role="tab"
              aria-selected={chatView === view}
              onClick={() => setChatView(view)}
              style={{
                border: 'none',
                borderRadius: 'var(--radius-pill)',
                padding: '3px 12px',
                fontSize: 11,
                fontWeight: 600,
                cursor: 'pointer',
                background: chatView === view ? 'var(--tone-accent-bg)' : 'transparent',
                color: chatView === view ? 'var(--tone-accent-fg)' : 'var(--color-text-secondary)',
              }}
            >
              {view === 'chat' ? 'Chat' : `Agents (${subagentCount})`}
            </button>
          ))}
        </div>
      )}
      {revealToast && (
        <div
          role="status"
          data-testid="reveal-tool-call-toast"
          style={{
            padding: '6px 10px',
            background: 'var(--tone-warning-bg)',
            color: 'var(--tone-warning-fg)',
            borderBottom: '1px solid var(--color-border)',
            fontSize: 11,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span>{revealToast}</span>
          <button
            type="button"
            onClick={() => setRevealToast(null)}
            aria-label="Dismiss notice"
            style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 12, padding: 0 }}
          >
            ✕
          </button>
        </div>
      )}
      <div ref={scrollRef} onScroll={handleChatScroll} style={{ flex: 1, overflowY: 'auto', padding: showConversations || (!viewingSubagent && uiMessages.length === 0) ? '0' : '12px 10px' }}>
        {showConversations || (!viewingSubagent && uiMessages.length === 0 && rootConversationCount > 0) ? (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px 8px', flexShrink: 0 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Recent</span>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <button onClick={() => { if (window.confirm('Clear all conversations?')) handleClearAll(); }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)', fontSize: 11, padding: '2px 4px' }}>Clear all</button>
                {showConversations && (uiMessages.length > 0 || viewingSubagent) && <button onClick={() => setShowConversations(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)', fontSize: 13, padding: '2px 4px', lineHeight: 1 }} title="Close">✕</button>}
              </div>
            </div>
            <ConversationTreeList
              conversations={mergedConversations}
              activeConversationId={viewingSubagent ? viewingSubagent.id : activeConversationId}
              formatDate={formatConversationDate}
              onSelectConversation={handleLoadConversation}
              onDeleteConversation={handleDeleteConversation}
              onGetClaudeSessionId={conv => {
                const extId = externalSessionIdOf(conv);
                if (extId) {
                  setClaudeIdDialogTarget({
                    sessionId: extId,
                    provider: isAntigravityConversation(conv) ? 'antigravity' : 'claude-code',
                    summary: conv.summary,
                  });
                }
              }}
            />
          </div>
        ) : viewingSubagent ? (
          viewingSubagent.uiMessages.length === 0 ? (
            <div style={{ padding: '16px 8px', fontSize: 12, color: 'var(--color-text-secondary)', textAlign: 'center' }}>
              {viewingSubagent.status === 'running' ? 'Subagent is starting…' : 'No messages recorded yet.'}
            </div>
          ) : (
            viewingSubagent.uiMessages.map((msg, i) => (
              <MessageBubble
                key={msg.id}
                msg={msg}
                isLast={i === viewingSubagent.uiMessages.length - 1}
                sendApproval={sendApproval}
                sendWebApproval={sendWebApproval}
                onSuggestion={handleSuggestion}
                workspacePath={workspacePath}
                onNavigateToLine={onNavigateToLine}
                readOnly
                onOpenSubagent={handleOpenSubagentById}
                externalSubagentProviders={externalSubagentProviders}
                subagentActivityOf={subagentActivityOf}
                subagentIdsByToolCall={subagentIdsByToolCall}
                highlightedToolCallId={highlightedToolCallId}
              />
            ))
          )
        ) : uiMessages.length === 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: 8, color: 'var(--color-text-secondary)', textAlign: 'center', padding: '12px 10px' }}>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: .4 }}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2 2z" /></svg>
            <p style={{ fontSize: 12, margin: 0 }}>Ask about your code</p>
          </div>
        ) : null}
        {agentsViewActive && subagentCount > 0 && (
          <AgentTree
            rootId={activeConversationId}
            childrenByParent={conversationTree.childrenByParent}
            activityOf={subagentActivityOf}
            onOpenChat={handleOpenSubagentById}
          />
        )}
        {!showConversations && !viewingSubagent && !(agentsViewActive && subagentCount > 0) && uiMessages.map((msg, i) => <MessageBubble key={msg.id} msg={msg} isLast={i === uiMessages.length - 1} sendApproval={sendApproval} sendWebApproval={sendWebApproval} onSuggestion={handleSuggestion} onAnswers={isLoading || conversationsLoading || meetingActive ? undefined : text => {
          sendMessage(text, activeFilePath, getEditorContext?.() ?? null, undefined, isTutorMode, false);
          onMessageSent?.();
        }} onVerbally={msg.role === 'assistant' && isTutorMode ? (text) => handleVerbally(msg.id, text) : undefined} isSpeaking={speakingMsgId === msg.id} isVerballyLoading={verballyLoadingId === msg.id} onReverted={handleEditReverted} workspacePath={workspacePath} onNavigateToLine={onNavigateToLine} onAcknowledge={() => handleAcknowledge(msg.id)} acknowledgeDisabled={isLoading || meetingActive} onOpenSubagent={handleOpenSubagentById} externalSubagentProviders={externalSubagentProviders} subagentIdsByToolCall={subagentIdsByToolCall} subagentActivityOf={subagentActivityOf} highlightedToolCallId={highlightedToolCallId} />)}
      </div>
      {!showConversations && !viewingSubagent && <InlineSystemGraph graph={graph} workspacePath={workspacePath} onOpenIogram={onOpenIogram} onNavigateToLine={onNavigateToLine} activeSystemNode={activeSystemNode} collapsed={iogramCollapsed} onCollapsedChange={setIogramCollapsed} />}
      {!showConversations && viewingSubagent ? (
        <div style={{ borderTop: '1px solid var(--color-border)', padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, background: 'var(--color-bg-subtle)', flexShrink: 0 }}>
          <span style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
            Read-only — only the parent agent can communicate with this subagent.
          </span>
          {viewingAncestry.length >= 2 && (
            <button
              type="button"
              onClick={() => handleLoadConversation(viewingAncestry[viewingAncestry.length - 2])}
              style={{ background: 'transparent', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-pill)', color: 'var(--color-text-primary)', fontSize: 11, padding: '4px 10px', cursor: 'pointer', flexShrink: 0 }}
            >
              ← Parent
            </button>
          )}
        </div>
      ) : (
      <div style={{ borderTop: '1px solid var(--color-border)', padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
        {backgroundSubagents.length > 0 && (
          <div
            data-testid="background-subagents"
            title={backgroundSubagents.map(record => record.summary ?? record.id).join('\n')}
            style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)', borderRadius: 6, padding: '4px 4px 4px 8px' }}
          >
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {backgroundSubagents.length === 1
                ? `Subagent running: ${backgroundSubagents[0].summary ?? 'Subagent'}`
                : `${backgroundSubagents.length} subagents running`}
              {' · the assistant continues when they finish'}
            </span>
            <button
              type="button"
              onClick={handleStopSubagents}
              disabled={stoppingSubagents}
              style={{ border: '1px solid var(--color-border)', background: 'none', borderRadius: 4, color: 'var(--color-text-primary)', cursor: 'pointer', fontSize: 11, padding: '2px 8px', flexShrink: 0 }}
            >
              {stoppingSubagents ? 'Stopping…' : backgroundSubagents.length === 1 ? 'Stop subagent' : 'Stop subagents'}
            </button>
          </div>
        )}
        {activeTimers.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {activeTimers.map(timer => (
              <span
                key={timer.id}
                data-testid={`timer-chip-${timer.id}`}
                title={`Fires at ${new Date(timer.firesAt).toLocaleTimeString()}: ${timer.note}`}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', background: 'var(--tone-neutral-bg)', borderRadius: 'var(--radius-pill)', padding: '2px 4px 2px 8px', fontSize: 11, color: 'var(--tone-neutral-fg)' }}
              >
                <span style={{ fontFamily: 'var(--font-mono, monospace)', color: 'var(--color-text-primary)' }}>{formatCountdown(timer.firesAt - timerNow)}</span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{timer.note}</span>
                <button
                  type="button"
                  onClick={() => cancelTimer(timer.id)}
                  title="Cancel timer"
                  aria-label="Cancel timer"
                  style={{ border: 'none', background: 'none', color: 'var(--color-text-secondary)', cursor: 'pointer', fontSize: 11, padding: '0 4px', flexShrink: 0 }}
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}
        {activeSystemNode && onOpenNode && <button onClick={() => onOpenNode(activeSystemNode)} title="Navigate to this node in System View" style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 5, background: 'var(--tone-accent-bg)', border: 'none', borderRadius: 'var(--radius-pill)', padding: '2px 8px', fontSize: 11, color: 'var(--tone-accent-fg)', cursor: 'pointer', flexShrink: 0 }}>◎ {activeSystemNode}</button>}
        {commitDiffContext && <div style={{ display: 'flex', alignItems: 'center', gap: 3, background: 'var(--tone-success-bg)', borderRadius: 'var(--radius-pill)', padding: '2px 6px 2px 8px', fontSize: 11, color: 'var(--tone-success-fg)', alignSelf: 'flex-start', maxWidth: '100%' }}><span style={{ fontSize: 10, flexShrink: 0 }}>⎇</span><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>commit {commitDiffContext.shortHash}</span><button onClick={onClearCommitDiffContext} title="Remove diff context" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', fontSize: 12, lineHeight: 1, padding: '0 1px', flexShrink: 0 }}>×</button></div>}
        {contextNodes.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{contextNodes.map(node => <div key={node.path} style={{ display: 'flex', alignItems: 'center', gap: 3, background: 'var(--tone-neutral-bg)', borderRadius: 'var(--radius-pill)', padding: '2px 6px 2px 8px', fontSize: 11, color: 'var(--tone-neutral-fg)', maxWidth: '100%' }}><span style={{ fontSize: 10, flexShrink: 0 }}>{node.type === 'directory' ? '📁' : '📄'}</span><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.name}</span><button onClick={() => onRemoveContextNode(node.path)} title="Remove from context" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', fontSize: 12, lineHeight: 1, padding: '0 1px', flexShrink: 0 }}>×</button></div>)}</div>}
        {attachments.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, paddingTop: 4 }}>{attachments.map(att => <AttachmentChip key={att.id} attachment={att} onRemove={() => setAttachments(prev => prev.filter(a => a.id !== att.id))} />)}</div>}
        {attachmentError && <div style={{ padding: '6px 10px', background: 'var(--tone-error-bg)', borderRadius: 'var(--radius-sm)', fontSize: 11, color: 'var(--tone-error-fg)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><span>{attachmentError}</span><button onClick={() => setAttachmentError(null)} style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 13, lineHeight: 1, padding: '0 2px' }}>×</button></div>}
        {verballyError && <div style={{ padding: '6px 10px', background: 'var(--tone-error-bg)', borderRadius: 'var(--radius-sm)', fontSize: 11, color: 'var(--tone-error-fg)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><span>🔊 Voice Memo: {verballyError}</span><button onClick={() => setVerballyError(null)} style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 13, lineHeight: 1, padding: '0 2px' }}>×</button></div>}
        {meetingError && <div style={{ padding: '6px 10px', background: 'var(--tone-error-bg)', borderRadius: 'var(--radius-sm)', fontSize: 11, color: 'var(--tone-error-fg)' }}>🎙 {meetingError}</div>}
        {isWatching && <div className="watching-alert" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '7px 10px', border: '1px solid var(--tone-warning-fg)', borderRadius: 'var(--radius-sm)', background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)' }}><span className="watching-dot" />Assistant is actively watching your progress</div>}
        {meetingDialog && !meetingActive && <div role="dialog" aria-label="Live meeting" style={{ padding: '10px 12px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', background: 'var(--color-bg-subtle)', fontSize: 12, color: 'var(--color-text-primary)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {meetingDialog.type === 'confirm-gemini'
            ? <span>Live meetings are only supported by <strong>Google Gemini</strong>. This meeting will be conducted with Gemini instead of {provider.label}. Is that OK?</span>
            : <span>Live meetings require a <strong>Google Gemini</strong> API key, which isn't configured. Click <strong>?</strong> above for setup instructions.</span>}
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <button onClick={() => setMeetingDialog(null)} style={{ background: 'transparent', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-pill)', color: 'var(--color-text-primary)', cursor: 'pointer', fontSize: 11, padding: '4px 12px' }}>{meetingDialog.type === 'confirm-gemini' ? 'Cancel' : 'Close'}</button>
            {meetingDialog.type === 'confirm-gemini' && <button onClick={() => { const go = meetingDialog.onConfirm; setMeetingDialog(null); go(); }} style={{ background: 'var(--tone-primary-bg)', border: 'none', borderRadius: 'var(--radius-pill)', color: 'var(--tone-primary-fg)', cursor: 'pointer', fontSize: 11, padding: '4px 12px', fontWeight: 600 }}>Continue with Gemini</button>}
          </div>
        </div>}
        {isTutorMode && !meetingActive && !meetingDialog && !showConversations && ['google', 'anthropic', 'openai'].includes(provider.id) && uiMessages.some(m => m.role === 'assistant') && onMeetingStart && <button onClick={() => {
          const startMeeting = () => void (async () => {
            const lines: string[] = [];
            for (const msg of uiMessages) {
              if (msg.role === 'user') {
                lines.push(`User: ${msg.content}`);
              } else {
                const text = msg.blocks.filter(b => b.type === 'text').map(b => (b as { type: 'text'; content: string }).content).join('\n').trim();
                if (text) lines.push(`Assistant: ${text}`);
              }
            }
            const parts: string[] = [lines.join('\n\n')];
            const editorCtx = getEditorContext?.();
            if (activeFilePath && editorCtx) {
              parts.push(`[ACTIVE FILE: ${activeFilePath}]\n${editorCtx}`);
            }
            try {
              const { diff } = await fetchOverallDiff();
              if (diff.trim()) parts.push(`[CURRENT GIT DIFF]\n${diff}`);
            } catch { /* ignore — diff is optional context */ }
            onMeetingStart(parts.join('\n\n---\n\n'));
          })();
          if (provider.id === 'google') { startMeeting(); return; }
          if (providerStatus.google === false) { setMeetingDialog({ type: 'key-required' }); return; }
          setMeetingDialog({ type: 'confirm-gemini', onConfirm: startMeeting });
        }} title="Start a live voice meeting" style={{ alignSelf: 'stretch', background: 'var(--tone-success-bg)', border: 'none', borderRadius: 'var(--radius-md)', color: 'var(--tone-success-fg)', cursor: 'pointer', fontSize: 12, padding: '7px 12px', fontWeight: 600, textAlign: 'center' }}>Start a meeting</button>}
        {meetingActive && <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '7px 10px', border: 'none', borderRadius: 'var(--radius-sm)', background: 'var(--tone-success-bg)', color: 'var(--tone-success-fg)' }}><span style={{ width: 7, height: 7, borderRadius: '50%', background: '#f5a623', boxShadow: '0 0 6px #f5a62399', display: 'inline-block', flexShrink: 0, animation: 'meeting-dot-pulse 2s ease-in-out infinite' }} />Live meeting in progress — chat is paused</div>}
        {queue.items.length > 0 && (
          <div aria-label="Pending messages" style={{ maxHeight: 110, overflowY: 'auto', fontSize: 12, color: 'var(--color-text-secondary)' }}>
            <span role="status">{queue.paused ? 'Queue paused' : 'Queued'} ({queue.items.length})</span>
            {queue.paused && <button onClick={resumeQueue} disabled={!!meetingActive}>Resume</button>}
            {queue.items.map(({ id, args }, index) => (
              <div key={id} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                  {index + 1}. {args[0]} {args[7]?.map(file => file.name).join(', ')}
                </span>
                <button aria-label={`Remove queued message ${index + 1}`} onClick={() => removeQueuedMessage(id)}>Remove</button>
              </div>
            ))}
          </div>
        )}
        <textarea ref={textareaRef} value={input} onChange={e => { setInput(e.target.value); onUserTyping?.(); }} onKeyDown={handleKeyDown} placeholder={queueing ? 'Enter to queue a follow-up…' : 'Ask anything… (Enter to send, Shift+Enter for newline)'} rows={3} disabled={!!meetingActive} style={{ background: 'var(--color-bg-input)', border: '1px solid var(--color-border)', borderRadius: 10, color: 'var(--color-text-primary)', fontSize: 12, padding: '9px 11px', resize: 'none', fontFamily: 'inherit', outline: 'none', width: '100%', boxSizing: 'border-box', opacity: meetingActive ? 0.4 : 1 }} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
          <input ref={fileInputRef} type="file" accept={ATTACHMENT_ACCEPT} multiple hidden onChange={e => { void handleAttachFiles(e.target.files); e.target.value = ''; }} />
          <button onClick={() => fileInputRef.current?.click()} disabled={!!meetingActive || attachments.length >= MAX_ATTACHMENTS} title="Attach images, PDFs, or text files" aria-label="Attach files" style={{ background: 'transparent', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-pill)', color: 'var(--color-text-secondary)', cursor: meetingActive || attachments.length >= MAX_ATTACHMENTS ? 'default' : 'pointer', padding: '5px 8px', display: 'inline-flex', alignItems: 'center', opacity: meetingActive || attachments.length >= MAX_ATTACHMENTS ? 0.4 : 1 }}><PaperclipIcon /></button>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}><button role="switch" aria-checked={isTutorMode} onClick={() => setIsTutorMode(!isTutorMode)} title={isTutorMode ? 'Mentor Mode on — AI will guide you step by step' : 'Enable Mentor Mode'} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', padding: '5px 4px', color: isTutorMode ? 'var(--color-text-primary)' : 'var(--color-text-secondary)', fontSize: 11, fontWeight: isTutorMode ? 600 : 400 }}><span style={{ position: 'relative', width: 26, height: 15, borderRadius: 'var(--radius-pill)', background: isTutorMode ? 'var(--tone-primary-bg)' : 'var(--tone-neutral-bg)', transition: 'background .15s ease', flexShrink: 0 }}><span style={{ position: 'absolute', top: 2, left: isTutorMode ? 13 : 2, width: 11, height: 11, borderRadius: '50%', background: isTutorMode ? 'var(--tone-primary-fg)' : 'var(--color-text-secondary)', transition: 'left .15s ease, background .15s ease' }} /></span>Mentor</button>{isLoading && <button onClick={() => stopExecution()} style={{ background: 'var(--tone-error-bg)', border: '1px solid transparent', borderRadius: 'var(--radius-pill)', color: 'var(--tone-error-fg)', cursor: 'pointer', fontSize: 12, padding: '5px 14px', fontWeight: 600 }}>Stop</button>}<button onClick={isRecording ? stopRecording : startRecording} disabled={isTranscribing || !!meetingActive} title={isRecording ? 'Stop recording' : isTranscribing ? 'Transcribing…' : 'Voice input'} style={{ background: isRecording ? 'var(--tone-error-bg)' : 'transparent', border: `1px solid ${isRecording ? 'transparent' : 'var(--color-border)'}`, borderRadius: 'var(--radius-pill)', color: isRecording ? 'var(--tone-error-fg)' : 'var(--color-text-secondary)', cursor: isTranscribing || meetingActive ? 'default' : 'pointer', padding: '5px 8px', display: 'inline-flex', alignItems: 'center', transition: 'background 0.15s ease, border-color 0.15s ease', opacity: meetingActive || isTranscribing ? 0.4 : 1 }}>{isTranscribing ? <span style={{ fontSize: 11 }}>…</span> : <MicIcon />}</button><button onClick={handleSend} disabled={sendDisabled} style={{ background: sendDisabled ? 'var(--color-bg-hover)' : 'var(--tone-primary-bg)', border: '1px solid transparent', borderRadius: 'var(--radius-pill)', color: sendDisabled ? 'var(--color-text-secondary)' : 'var(--tone-primary-fg)', cursor: sendDisabled ? 'default' : 'pointer', fontSize: 12, padding: '5px 15px', fontWeight: 600 }}>{queueing ? 'Queue' : 'Send'}</button></div>
        </div>
      </div>
      )}
      {claudeIdDialogTarget && (
        <ClaudeSessionIdDialog
          sessionId={claudeIdDialogTarget.sessionId}
          provider={claudeIdDialogTarget.provider}
          summary={claudeIdDialogTarget.summary}
          workspacePath={workspacePath}
          onClose={() => setClaudeIdDialogTarget(null)}
          onOpenInTerminal={runCommandInTerminal}
        />
      )}
    </div>;
});
CodingAssistant.displayName = 'CodingAssistant';
