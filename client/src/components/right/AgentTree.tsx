import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ConversationRecord } from '../../api/conversations';
import { RoleAvatar } from '../settings/RoleAvatar';
import { isAntigravityConversation, isClaudeCodeConversation } from './ConversationTreeList';
import { SubagentActivity, useStale } from './SubagentActivity';

/**
 * The conversation's subagents as a tree that branches downward from the parent agent. Each
 * agent is a robot in its runtime's color (or its role's avatar). Running agents have a spinner
 * beside them, and aborted or failed ones a red outline. Labels sit under the agents, narrowing
 * and wrapping to fit the panel, and move to a hover tooltip only when even narrow labels don't
 * fit. Clicking an agent expands its children and shows its label with a link to its chat.
 */

/** Label widths to try, widest first; narrower ones wrap onto two lines. */
const LABEL_WIDTHS = [170, 120, 84, 60] as const;

/** Runtime colors, matching the conversation list: Claude Code, Antigravity, local. */
export function agentColor(record: ConversationRecord): string {
  if (isClaudeCodeConversation(record)) return 'var(--color-claude-code)';
  if (isAntigravityConversation(record)) return 'var(--color-antigravity)';
  return '#4ec9b0';
}

/** What a running agent is doing, from the last block of its latest reply, in both tenses. */
export interface AgentActivityVerb { present: string; past: string }

const VERBS: Record<string, AgentActivityVerb> = {
  edit: { present: 'Editing', past: 'Edited' },
  read: { present: 'Reading', past: 'Read' },
  search: { present: 'Searching', past: 'Searched' },
  browse: { present: 'Browsing', past: 'Browsed' },
  run: { present: 'Running a command', past: 'Ran a command' },
  delegate: { present: 'Delegating', past: 'Delegated' },
  plan: { present: 'Planning', past: 'Planned' },
  talk: { present: 'Talking', past: 'Talked' },
  think: { present: 'Thinking', past: 'Thought' },
  work: { present: 'Working', past: 'Worked' },
};

/** Iodine's tools plus the Claude Code and Antigravity names that appear in subagent transcripts. */
const TOOL_KINDS: Record<string, keyof typeof VERBS> = {
  edit_file: 'edit', write_file: 'edit', Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit',
  replace_file_content: 'edit', multi_replace_file_content: 'edit', write_to_file: 'edit',
  read_file: 'read', Read: 'read', NotebookRead: 'read', view_file: 'read', view_code_item: 'read',
  search_files: 'search', list_directory: 'search', Grep: 'search', Glob: 'search', LS: 'search',
  grep_search: 'search', find_by_name: 'search', list_dir: 'search', codebase_search: 'search',
  web_fetch: 'browse', WebFetch: 'browse', WebSearch: 'browse', read_url_content: 'browse', search_web: 'browse',
  run_terminal_command: 'run', Bash: 'run', run_command: 'run',
  fork_subagent: 'delegate', message_subagent: 'delegate', wait_subagent: 'delegate', Task: 'delegate', Agent: 'delegate',
  set_plan_step: 'plan', append_plan_note: 'plan', TodoWrite: 'plan', manage_task: 'plan',
};

export function agentActivityVerb(record: ConversationRecord): AgentActivityVerb | null {
  const messages = record.uiMessages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    const blocks = message.blocks ?? [];
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j];
      if (block.type === 'tool') return VERBS[TOOL_KINDS[block.name] ?? 'work'];
      if (block.type === 'text' && block.content.trim()) return VERBS.talk;
      if (block.type === 'thought' && block.content.trim()) return VERBS.think;
    }
    return null;
  }
  return null;
}

export function agentLabel(record: ConversationRecord): string {
  return record.role?.title ?? `Subagent (${record.model ?? record.runtime ?? 'local'})`;
}

export function RobotIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style={{ display: 'block' }}>
      <circle cx="12" cy="2.6" r="1.6" />
      <rect x="11.25" y="3.6" width="1.5" height="3" />
      <rect x="1" y="11" width="1.6" height="4.5" rx="0.8" />
      <rect x="21.4" y="11" width="1.6" height="4.5" rx="0.8" />
      {/* Head, with eyes and mouth cut out. */}
      <path
        fillRule="evenodd"
        d="M6.5 6.5h11a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-11a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3zM9 10.6a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4zm6 0a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4zM8.5 16.4v1.3h7v-1.3z"
      />
    </svg>
  );
}

interface AgentTreeProps {
  rootId: string;
  childrenByParent: ReadonlyMap<string, ConversationRecord[]>;
  /** When each running subagent's last update arrived; null when it isn't running here. */
  activityOf: (subagentId: string) => { lastUpdateAt: number } | null;
  onOpenChat: (subagentId: string) => void;
}

export function AgentTree({ rootId, childrenByParent, activityOf, onOpenChat }: AgentTreeProps) {
  // The parent starts expanded; every agent below it starts collapsed.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set([rootId]));
  // Records' timestamps change on every update, so keep siblings in the order they first appeared.
  const firstSeen = useRef(new Map<string, number>());
  const childrenOf = (id: string) => {
    const children = childrenByParent.get(id) ?? [];
    for (const child of children) {
      if (!firstSeen.current.has(child.id)) firstSeen.current.set(child.id, firstSeen.current.size);
    }
    return [...children].sort((a, b) => firstSeen.current.get(a.id)! - firstSeen.current.get(b.id)!);
  };
  // Labels start at the widest width. While the tree is wider than the panel, the next narrower
  // width is tried (before paint), and only when the narrowest still doesn't fit do labels become
  // hover tooltips. A resize or a change to the tree starts again from the widest.
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [labelLevel, setLabelLevel] = useState(0);
  const labelWidth: number | null = LABEL_WIDTHS[labelLevel] ?? null;
  const showLabels = labelWidth !== null;
  const structureKey = [...expanded].sort().map(id => `${id}:${(childrenByParent.get(id) ?? []).map(c => c.id).join(',')}`).join('|');
  useLayoutEffect(() => { setLabelLevel(0); }, [structureKey]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (showLabels && viewport && content && content.offsetWidth > viewport.clientWidth) {
      setLabelLevel(level => level + 1);
    }
  });
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;
    let lastWidth = viewport.clientWidth;
    const observer = new ResizeObserver(() => {
      if (viewport.clientWidth === lastWidth) return;
      lastWidth = viewport.clientWidth;
      setLabelLevel(0);
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  const toggle = (id: string) => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const renderChildren = (parentId: string) => {
    const children = childrenOf(parentId);
    if (!children.length || !expanded.has(parentId)) return null;
    return (
      <div className="agent-tree-children">
        {children.map(child => (
          <div key={child.id} className="agent-tree-child">
            <AgentNode
              record={child}
              expanded={expanded.has(child.id)}
              childCount={childrenOf(child.id).length}
              labelWidth={labelWidth}
              activity={child.status === 'running' ? activityOf(child.id) ?? { lastUpdateAt: 0 } : null}
              onToggle={() => toggle(child.id)}
              onOpenChat={() => onOpenChat(child.id)}
            />
            {renderChildren(child.id)}
          </div>
        ))}
      </div>
    );
  };

  const rootChildren = childrenOf(rootId);
  const rootLabel = `Parent agent · ${rootChildren.length} subagent${rootChildren.length === 1 ? '' : 's'}`;
  return (
    <div ref={viewportRef} data-testid="agent-tree" data-labels={showLabels ? 'inline' : 'hover'} data-label-width={labelWidth ?? undefined} style={{ overflowX: 'auto', display: 'flex' }}>
      <div ref={contentRef} data-testid="agent-tree-content" style={{ margin: '0 auto', padding: '16px 8px 24px', display: 'flex', flexDirection: 'column', alignItems: 'center', flexShrink: 0 }}>
      <button
        type="button"
        className="agent-node"
        data-testid="agent-node-root"
        aria-expanded={expanded.has(rootId)}
        aria-label="Parent agent"
        onClick={() => toggle(rootId)}
        style={{ ...nodeButtonStyle, color: 'var(--color-text-primary)' }}
      >
        <span style={iconRingStyle('transparent')}><RobotIcon size={22} /></span>
        {!showLabels && <span className="agent-node-label">{rootLabel}</span>}
      </button>
      {showLabels && <span className="agent-node-inline-label" style={{ maxWidth: 'none' }}>{rootLabel}</span>}
      {renderChildren(rootId)}
      </div>
    </div>
  );
}

/** Spinner and child count sit just right of the icon, outside the box the branch lines center on. */
const extrasStyle: React.CSSProperties = {
  position: 'absolute',
  left: '100%',
  top: '50%',
  transform: 'translateY(-50%)',
  marginLeft: 3,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
  color: 'var(--color-text-secondary)',
};

const nodeButtonStyle: React.CSSProperties = {
  position: 'relative',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  background: 'none',
  border: 'none',
  padding: 0,
  cursor: 'pointer',
};

const iconRingStyle = (ring: string): React.CSSProperties => ({
  display: 'inline-flex',
  padding: 4,
  borderRadius: '50%',
  borderWidth: 2,
  borderStyle: 'solid',
  borderColor: ring,
  background: 'var(--color-bg-subtle)',
});

/** Under-agent label at a given width; narrower than the widest, it wraps onto two lines. */
function inlineLabelStyle(width: number): React.CSSProperties {
  return width === LABEL_WIDTHS[0]
    ? { maxWidth: width }
    : { maxWidth: width, whiteSpace: 'normal', overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' };
}

function AgentNode({ record, expanded, childCount, labelWidth, activity, onToggle, onOpenChat }: {
  record: ConversationRecord;
  expanded: boolean;
  childCount: number;
  /** Width of the label under the agent; null when the tree is too wide and labels are hover tooltips. */
  labelWidth: number | null;
  activity: { lastUpdateAt: number } | null;
  onToggle: () => void;
  onOpenChat: () => void;
}) {
  const label = agentLabel(record);
  const failed = record.status === 'aborted' || record.status === 'error';
  // While updates arrive: spinner and "Editing". Once quiet for 30 s: no spinner and "Edited".
  const stale = useStale(activity ? activity.lastUpdateAt : null);
  const verb = activity ? agentActivityVerb(record) : null;
  const doing = verb ? (stale ? verb.past : verb.present) : null;
  const doingLine = doing && <span className="agent-node-doing" data-testid={`agent-doing-${record.id}`}>{doing}</span>;
  return (
    <>
      <button
        type="button"
        className="agent-node"
        data-testid={`agent-node-${record.id}`}
        data-status={record.status ?? 'completed'}
        aria-expanded={expanded}
        aria-label={label}
        onClick={onToggle}
        style={{ ...nodeButtonStyle, color: agentColor(record) }}
      >
        <span style={iconRingStyle(failed ? 'var(--tone-error-fg)' : 'transparent')}>
          {record.role ? <RoleAvatar roleId={record.role.id} size={18} /> : <RobotIcon size={18} />}
        </span>
        {((activity && !stale) || (!expanded && childCount > 0)) && (
          <span style={extrasStyle}>
            {activity && !stale && <SubagentActivity lastUpdateAt={activity.lastUpdateAt} />}
            {!expanded && childCount > 0 && <span style={{ fontSize: 9 }} aria-label={`${childCount} subagents`}>+{childCount}</span>}
          </span>
        )}
        {!expanded && labelWidth === null && <span className="agent-node-label">{doing ? `${label} · ${doing}` : label}</span>}
      </button>
      {!expanded && labelWidth !== null && (
        <>
          <span className="agent-node-inline-label" style={inlineLabelStyle(labelWidth)} title={label} onClick={onToggle}>{label}</span>
          {doingLine}
        </>
      )}
      {expanded && (
        <div data-testid={`agent-caption-${record.id}`} style={{ marginTop: 4, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, fontSize: 10, maxWidth: 160, textAlign: 'center' }}>
          <span style={{ color: 'var(--color-text-primary)' }}>{label}</span>
          {doingLine}
          <button
            type="button"
            onClick={onOpenChat}
            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--tone-accent-fg)', fontSize: 10, textDecoration: 'underline' }}
          >
            Open chat →
          </button>
        </div>
      )}
    </>
  );
}
