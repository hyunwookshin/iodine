import { useMemo, useState } from 'react';
import type { ConversationRecord } from '../../api/conversations';
import { ConversationIcon } from './ConversationIcon';
import { RoleAvatar } from '../settings/RoleAvatar';

export interface ConversationTreeIndex {
  byId: Map<string, ConversationRecord>;
  childrenByParent: Map<string, ConversationRecord[]>;
  roots: ConversationRecord[];
}

export function buildConversationTreeIndex(conversations: ConversationRecord[]): ConversationTreeIndex {
  const byId = new Map<string, ConversationRecord>();
  for (const conv of conversations) byId.set(conv.id, conv);

  const childrenByParent = new Map<string, ConversationRecord[]>();
  const roots: ConversationRecord[] = [];

  for (const conv of conversations) {
    if (conv.parentId && byId.has(conv.parentId)) {
      const list = childrenByParent.get(conv.parentId) ?? [];
      list.push(conv);
      childrenByParent.set(conv.parentId, list);
    } else if (!conv.parentId) {
      roots.push(conv);
    }
  }

  roots.sort((a, b) => b.timestamp - a.timestamp);
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
  }

  return { byId, childrenByParent, roots };
}

/** Returns ancestry chain from root down to `id` (inclusive). */
export function getConversationAncestry(
  id: string,
  byId: Map<string, ConversationRecord>,
): ConversationRecord[] {
  const chain: ConversationRecord[] = [];
  const seen = new Set<string>();
  let cursor = byId.get(id);
  while (cursor && !seen.has(cursor.id)) {
    chain.push(cursor);
    seen.add(cursor.id);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return chain.reverse();
}

export function conversationLabel(conv: ConversationRecord, formatDate: (ts: number) => string): string {
  return conv.summary?.trim() || formatDate(conv.timestamp);
}

export function isClaudeCodeConversation(conv: Pick<ConversationRecord, 'runtime' | 'model' | 'provider'>): boolean {
  return conv.runtime === 'claude-code' || conv.model === 'claude-code' || conv.provider === 'claude-code';
}

export function isAntigravityConversation(conv: Pick<ConversationRecord, 'runtime' | 'model' | 'provider'>): boolean {
  return conv.runtime === 'antigravity' || conv.model === 'antigravity' || conv.provider === 'antigravity';
}

export function externalSessionIdOf(conv: Pick<ConversationRecord, 'claudeSessionId' | 'antigravityConversationId' | 'runtime' | 'model' | 'provider'>): string | null {
  if (isClaudeCodeConversation(conv)) return conv.claudeSessionId ?? null;
  if (isAntigravityConversation(conv)) return conv.antigravityConversationId ?? null;
  return null;
}

/**
 * Displays the ancestry trail: "⌄ grandparent  ⌄ parent  • child" (chevrons are CaretIcon)
 * Ancestors are clickable to navigate back up the hierarchy.
 */
export function AncestryBreadcrumb({
  chain,
  formatDate,
  onSelect,
  suffix,
}: {
  chain: ConversationRecord[];
  formatDate: (ts: number) => string;
  onSelect: (conv: ConversationRecord) => void;
  suffix?: string;
}) {
  if (chain.length === 0) return null;
  return (
    <div
      aria-label="Conversation ancestry"
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 4,
        padding: '5px 10px',
        fontSize: 11,
        background: 'var(--color-bg-subtle)',
        borderBottom: '1px solid var(--color-border)',
        color: 'var(--color-text-secondary)',
        flexShrink: 0,
      }}
    >
      {chain.map((node, index) => {
        const isLast = index === chain.length - 1 && !suffix;
        const label = conversationLabel(node, formatDate);
        if (isLast) {
          return (
            <span
              key={node.id}
              data-ancestry-current="true"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                color: 'var(--color-text-primary)',
                fontWeight: 600,
                maxWidth: 180,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={label}
            >
              {isClaudeCodeConversation(node) || isAntigravityConversation(node) || !node.icon ? (
                <span
                  aria-hidden="true"
                  style={{
                    color: isClaudeCodeConversation(node)
                      ? 'var(--color-claude-code)'
                      : isAntigravityConversation(node)
                        ? 'var(--color-antigravity)'
                        : '#4ec9b0',
                    fontSize: 11,
                  }}
                >
                  •
                </span>
              ) : (
                <ConversationIcon
                  name={node.icon}
                  size={12}
                  style={{ color: '#4ec9b0' }}
                />
              )}
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
            </span>
          );
        }
        return (
          <button
            key={node.id}
            type="button"
            onClick={() => onSelect(node)}
            title={`Go to ${label}`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              background: 'none',
              border: 'none',
              padding: '1px 4px',
              borderRadius: 4,
              cursor: 'pointer',
              color: 'var(--color-text-secondary)',
              fontSize: 11,
              maxWidth: 160,
            }}
            onMouseEnter={e => { e.currentTarget.style.background = 'var(--color-bg-hover)'; e.currentTarget.style.color = 'var(--color-text-primary)'; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = 'var(--color-text-secondary)'; }}
          >
            <CaretIcon expanded />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
          </button>
        );
      })}
      {suffix && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--color-text-primary)', fontWeight: 500 }}>
          <span aria-hidden="true" style={{ color: '#4ec9b0', fontSize: 11 }}>•</span>
          <span>{suffix}</span>
        </span>
      )}
    </div>
  );
}

/** Same stroked chevron as the file explorer; rotates instead of swapping glyphs so the toggle animates. */
function CaretIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
      style={{ flexShrink: 0, transform: expanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s ease' }}
    >
      <path d="M4.5 2L8.5 6L4.5 10" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

interface ConversationTreeListProps {
  conversations: ConversationRecord[];
  activeConversationId?: string | null;
  formatDate: (ts: number) => string;
  onSelectConversation: (conv: ConversationRecord) => void;
  onDeleteConversation: (id: string) => void;
  onGetClaudeSessionId?: (conv: ConversationRecord) => void;
}

/**
 * Renders root conversations folded by default.
 * - Clicking ONLY the chevron expands or collapses immediate children recursively.
 * - Chats without children (including grandchildren) do not show a chevron.
 * - Expanded children are rendered flat (NOT indented).
 * - When a parent is expanded, everything outside `(focusedParent + immediateChildren)` is grayed out
 *   yet remains fully clickable/accessible. No header row is inserted above the list, so rows
 *   (and the chevron just clicked) never shift under the cursor when toggling.
 */
export function ConversationTreeList({
  conversations,
  activeConversationId,
  formatDate,
  onSelectConversation,
  onDeleteConversation,
  onGetClaudeSessionId,
}: ConversationTreeListProps) {
  const { byId, childrenByParent, roots } = useMemo(
    () => buildConversationTreeIndex(conversations),
    [conversations],
  );
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [focusedScopeParentId, setFocusedScopeParentId] = useState<string | null>(null);

  // If the focused scope parent no longer exists (e.g., deleted), clear it cleanly.
  const effectiveFocusId = focusedScopeParentId && byId.has(focusedScopeParentId) && expandedIds.has(focusedScopeParentId)
    ? focusedScopeParentId
    : null;

  const toggleExpand = (id: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        // Collapse this node and any expanded descendants beneath it.
        const removeSubtree = (nodeId: string) => {
          next.delete(nodeId);
          for (const child of childrenByParent.get(nodeId) ?? []) {
            removeSubtree(child.id);
          }
        };
        removeSubtree(id);

        // Shift focused scope up to parent if still expanded, else clear dimming.
        setFocusedScopeParentId(curr => {
          if (!curr) return null;
          if (curr === id || !next.has(curr)) {
            const parentId = byId.get(id)?.parentId;
            return parentId && next.has(parentId) ? parentId : null;
          }
          return curr;
        });
      } else {
        next.add(id);
        setFocusedScopeParentId(id);
      }
      return next;
    });
  };

  // Flatten visible rows recursively without indentation.
  const visibleRows = useMemo(() => {
    const rows: ConversationRecord[] = [];
    const visit = (node: ConversationRecord) => {
      rows.push(node);
      if (expandedIds.has(node.id)) {
        const children = childrenByParent.get(node.id) ?? [];
        for (const child of children) visit(child);
      }
    };
    for (const root of roots) visit(root);
    return rows;
  }, [roots, expandedIds, childrenByParent]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div style={{ flex: 1, overflowY: 'auto' }}>
        {visibleRows.map(conv => {
          const children = childrenByParent.get(conv.id) ?? [];
          const hasChildren = children.length > 0;
          const isExpanded = hasChildren && expandedIds.has(conv.id);
          const isSubagent = Boolean(conv.parentId);
          const isActive = conv.id === activeConversationId;

          const inScope = effectiveFocusId === null
            || conv.id === effectiveFocusId
            || conv.parentId === effectiveFocusId;
          const isFocusedParent = effectiveFocusId !== null && conv.id === effectiveFocusId;
          const isFocusedChild = effectiveFocusId !== null && conv.parentId === effectiveFocusId;

          const title = conversationLabel(conv, formatDate);
          const isClaudeCode = isClaudeCodeConversation(conv);
          const isAntigravity = isAntigravityConversation(conv);
          const isExternalCli = isClaudeCode || isAntigravity;
          const externalId = externalSessionIdOf(conv);
          const isFailed = conv.status === 'error' || conv.status === 'aborted';
          const cliColor = isClaudeCode ? 'var(--color-claude-code)' : 'var(--color-antigravity)';
          const cliBg = isClaudeCode ? 'var(--color-claude-code-bg)' : 'var(--color-antigravity-bg)';
          const cliBorder = isClaudeCode ? 'var(--color-claude-code-border)' : 'var(--color-antigravity-border)';
          const cliLabel = isClaudeCode ? 'Claude Code' : 'Antigravity';
          const statusColor = conv.status === 'running'
            ? '#e7c547'
            : isFailed
              ? 'var(--color-error)'
              : isExternalCli
                ? cliColor
                : '#4ec9b0';

          return (
            <div
              key={conv.id}
              data-conversation-id={conv.id}
              data-claude-code={isClaudeCode ? 'true' : 'false'}
              data-antigravity={isAntigravity ? 'true' : 'false'}
              data-status={conv.status ?? ''}
              data-dimmed={inScope ? 'false' : 'true'}
              data-in-scope={inScope ? 'true' : 'false'}
              style={{
                position: 'relative',
                display: 'flex',
                alignItems: 'stretch',
                borderTop: '1px solid var(--color-border)',
                borderLeft: isExternalCli
                  ? `3px solid ${isFailed ? 'var(--color-error)' : cliColor}`
                  : isFocusedParent
                    ? '3px solid var(--color-accent, #0e639c)'
                    : isFocusedChild
                      ? '3px solid #4ec9b080'
                      : '3px solid transparent',
                opacity: inScope ? 1 : 0.38,
                background: isActive ? 'var(--color-bg-selected, rgba(255,255,255,0.06))' : 'transparent',
                transition: 'opacity 0.15s ease',
              }}
              onMouseEnter={e => { (e.currentTarget.querySelector('.conv-delete') as HTMLElement | null)?.style.setProperty('opacity', '1'); }}
              onMouseLeave={e => { (e.currentTarget.querySelector('.conv-delete') as HTMLElement | null)?.style.setProperty('opacity', '0'); }}
            >
              {hasChildren && (
                <button
                  type="button"
                  aria-label={`${isExpanded ? 'Collapse' : 'Expand'} subagents of ${title}`}
                  aria-expanded={isExpanded}
                  onClick={e => {
                    e.stopPropagation();
                    toggleExpand(conv.id);
                  }}
                  style={{
                    width: 26,
                    height: 26,
                    alignSelf: 'center',
                    borderRadius: '50%',
                    flexShrink: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    color: isExpanded ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
                    fontSize: 12,
                    padding: 0,
                  }}
                  onMouseEnter={e => (e.currentTarget.style.background = 'var(--color-bg-hover)')}
                  onMouseLeave={e => (e.currentTarget.style.background = 'none')}
                >
                  <CaretIcon expanded={isExpanded} />
                </button>
              )}
              <button
                type="button"
                onClick={() => onSelectConversation(conv)}
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: 'block',
                  textAlign: 'left',
                  padding: hasChildren ? '10px 36px 10px 4px' : '10px 36px 10px 12px',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                }}
                onMouseEnter={e => (e.currentTarget.style.background = 'var(--color-bg-hover)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'none')}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  {isExternalCli ? (
                    <span
                      aria-hidden="true"
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: '50%',
                        background: cliColor,
                        flexShrink: 0,
                      }}
                    />
                  ) : conv.icon ? (
                    <ConversationIcon name={conv.icon} size={13} />
                  ) : null}
                  <span style={{ fontSize: 12, color: 'var(--color-text-primary)', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {title}
                  </span>
                  {isSubagent && isExternalCli ? (
                    <>
                      <span
                        style={{
                          fontSize: 9,
                          fontWeight: 700,
                          padding: '1px 6px',
                          borderRadius: 999,
                          border: `1px solid ${cliBorder}`,
                          color: cliColor,
                          background: cliBg,
                          flexShrink: 0,
                          textTransform: 'uppercase',
                          letterSpacing: '0.03em',
                        }}
                      >
                        {cliLabel}
                      </span>
                      {conv.status === 'running' && (
                        <span style={{ fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 999, border: '1px solid #e7c54766', color: '#e7c547', background: '#e7c5471c', flexShrink: 0, textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                          running
                        </span>
                      )}
                      {isFailed && (
                        <span
                          data-testid={`claude-error-badge-${conv.id}`}
                          style={{
                            fontSize: 9,
                            fontWeight: 700,
                            padding: '1px 6px',
                            borderRadius: 999,
                            border: '1px solid #ef4444',
                            color: '#ffffff',
                            background: '#dc2626',
                            flexShrink: 0,
                            textTransform: 'uppercase',
                            letterSpacing: '0.03em',
                          }}
                        >
                          {conv.status === 'error' ? '✕ error' : '✕ aborted'}
                        </span>
                      )}
                    </>
                  ) : isSubagent ? (
                    <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 999, border: `1px solid ${statusColor}55`, color: statusColor, background: `${statusColor}18`, flexShrink: 0, textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                      {conv.status === 'running' ? 'running' : (conv.runtime ?? 'subagent')}
                    </span>
                  ) : null}
                  {hasChildren && (
                    <span style={{ fontSize: 10, color: 'var(--color-text-secondary)', flexShrink: 0 }}>
                      ({children.length})
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--color-text-secondary)', marginTop: 2, minWidth: 0 }}>
                  {isSubagent && conv.role && (
                    <span
                      data-testid={`role-badge-${conv.id}`}
                      title={conv.role.description || conv.role.title}
                      style={{
                        flexShrink: 0,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                        padding: '0 6px 0 4px',
                        borderRadius: 999,
                        border: '1px solid var(--color-border)',
                        color: 'var(--color-text-primary)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <RoleAvatar roleId={conv.role.id} size={12} />
                      {conv.role.title}
                    </span>
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {conv.summary ? `${formatDate(conv.timestamp)} · ` : ''}
                    {`${conv.history.length} message${conv.history.length !== 1 ? 's' : ''}`}
                    {isSubagent && conv.model && (!isExternalCli || (isAntigravity && conv.model.startsWith('gemini-')) || (isClaudeCode && conv.model !== 'claude-code' && conv.model.startsWith('claude-'))) ? ` · ${conv.model}` : ''}
                  </span>
                  {isExternalCli && externalId && onGetClaudeSessionId && (
                    <span
                      role="button"
                      tabIndex={0}
                      onClick={e => {
                        e.stopPropagation();
                        onGetClaudeSessionId(conv);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          e.stopPropagation();
                          onGetClaudeSessionId(conv);
                        }
                      }}
                      title={`Copy ${cliLabel} ID or resume command`}
                      style={{
                        marginLeft: 'auto',
                        padding: '1px 6px',
                        borderRadius: 4,
                        border: `1px solid ${cliBorder}`,
                        background: cliBg,
                        color: cliColor,
                        fontSize: 9,
                        fontWeight: 700,
                        letterSpacing: '0.04em',
                        cursor: 'pointer',
                        flexShrink: 0,
                      }}
                    >
                      GET ID
                    </span>
                  )}
                </div>
              </button>
              <button
                type="button"
                className="conv-delete"
                onClick={e => {
                  e.stopPropagation();
                  const promptMsg = hasChildren
                    ? 'Delete this conversation and its subagent chats?'
                    : 'Delete this conversation?';
                  if (window.confirm(promptMsg)) onDeleteConversation(conv.id);
                }}
                title="Delete conversation"
                style={{
                  position: 'absolute',
                  right: 6,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: 'var(--color-text-secondary)',
                  padding: 4,
                  opacity: 0,
                  transition: 'opacity 0.15s',
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6l-1 14H6L5 6" />
                  <path d="M10 11v6M14 11v6" />
                  <path d="M9 6V4h6v2" />
                </svg>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

