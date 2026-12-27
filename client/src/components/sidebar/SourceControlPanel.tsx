import { useState, useEffect, useRef } from 'react';
import { useSourceControl } from '../../hooks/useSourceControl';
import { fetchRefGithubUrl } from '../../api/files';
import type { GitChange, GitCommit, GitBranchInfo, ConfirmDialog } from '../../hooks/useSourceControl';

// ─── helpers ─────────────────────────────────────────────────────────────────

function statusInfo(status: string): { label: string; color: string } {
  switch (status) {
    case 'M':  return { label: 'M', color: '#e9b44c' };
    case 'A':  return { label: 'A', color: '#73c991' };
    case 'D':  return { label: 'D', color: '#f44747' };
    case 'R':  return { label: 'R', color: '#569cd6' };
    case 'C':  return { label: 'C', color: '#569cd6' };
    case '??': return { label: 'U', color: '#73c991' };
    default:   return { label: status[0] ?? '?', color: '#cccccc' };
  }
}

function refStyle(ref: string): React.CSSProperties {
  if (ref === 'HEAD') return {};
  if (ref.startsWith('tag: ')) {
    return { background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)' };
  }
  if (ref.includes('/')) {
    return { background: 'var(--tone-success-bg)', color: 'var(--tone-success-fg)' };
  }
  return { background: 'var(--tone-accent-bg)', color: 'var(--tone-accent-fg)' };
}

// ─── small shared widgets ─────────────────────────────────────────────────────

function IconButton({ onClick, title, disabled, children, style }: {
  onClick: (e: React.MouseEvent) => void;
  title: string;
  disabled?: boolean;
  children: React.ReactNode;
  style?: React.CSSProperties;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      disabled={disabled}
      style={{
        width: 20, height: 20,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: 'var(--color-text-secondary)', fontSize: 13,
        background: 'transparent', border: 'none',
        cursor: disabled ? 'default' : 'pointer',
        borderRadius: 'var(--radius-xs)', padding: 0, lineHeight: 1,
        opacity: disabled ? 0.5 : 1,
        ...style,
      }}
    >
      {children}
    </button>
  );
}

function SectionHeader({ open, onToggle, title, count }: {
  open: boolean; onToggle: () => void; title: string; count?: number;
}) {
  return (
    <div
      onClick={onToggle}
      style={{
        display: 'flex', alignItems: 'center', gap: 4,
        padding: '5px 8px', cursor: 'pointer',
        fontSize: 11, fontWeight: 700, letterSpacing: '0.06em',
        textTransform: 'uppercase', color: 'var(--color-text-secondary)',
        background: 'var(--color-bg-subtle)',
        borderRadius: 'var(--radius-xs)',
        userSelect: 'none',
      }}
    >
      <span style={{ fontSize: 9, display: 'inline-block', width: 10 }}>
        {open ? '▾' : '▸'}
      </span>
      {title}
      {count !== undefined && (
        <span style={{ fontWeight: 400, marginLeft: 2 }}>({count})</span>
      )}
    </div>
  );
}

function RefBadge({ name }: { name: string }) {
  if (name === 'HEAD') return null;
  const label = name.startsWith('tag: ') ? name.slice(5) : name;
  const isRemote = name.includes('/') || name.startsWith('tag: ');

  const handleClick = isRemote ? async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const { githubUrl } = await fetchRefGithubUrl(name);
      if (githubUrl) window.open(githubUrl, '_blank', 'noopener,noreferrer');
    } catch { /* ignore */ }
  } : undefined;

  return (
    <span
      onClick={handleClick}
      title={isRemote ? `Open ${label} on GitHub` : label}
      style={{
        ...refStyle(name),
        fontSize: 10, padding: '1px 6px', borderRadius: 'var(--radius-xs)',
        display: 'inline-block',
        maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        lineHeight: '16px',
        cursor: isRemote ? 'pointer' : 'default',
      }}
    >
      {label}
    </span>
  );
}

function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
      color: 'var(--color-text-secondary)', fontSize: 12,
      padding: '0 16px', textAlign: 'center',
    }}>
      {children}
    </div>
  );
}

// ─── file change rows ─────────────────────────────────────────────────────────

const FILE_ROW_ACTION_STYLE: React.CSSProperties = { width: 18, height: 18 };

function FileRow({ item, isActive, actionIcon, actionTitle, onAction, onDiscard, onOpen }: {
  item: GitChange;
  isActive?: boolean;
  actionIcon: string;
  actionTitle: string;
  onAction: (relPath: string) => void;
  onDiscard: (relPath: string, isUntracked: boolean) => void;
  onOpen: (absPath: string) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const { label, color } = statusInfo(item.status);
  const parts = item.relPath.replace(/\\/g, '/').split('/');
  const fileName = parts[parts.length - 1];
  const dirPart = parts.length > 1 ? parts.slice(0, -1).join('/') : '';

  useEffect(() => {
    if (isActive) {
      rowRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [isActive]);

  const handleDiscard = (e: React.MouseEvent) => {
    e.stopPropagation();
    const isUntracked = item.status === '??';
    const msg = isUntracked
      ? `Delete '${item.relPath}'? This cannot be undone.`
      : `Discard changes to '${item.relPath}'?`;
    if (!window.confirm(msg)) return;
    onDiscard(item.relPath, isUntracked);
  };

  const handleOpen = () => {
    onOpen(item.path);
  };

  return (
    <div
      ref={rowRef}
      data-scm-file={item.relPath}
      data-active={isActive ? 'true' : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={handleOpen}
      style={{
        display: 'flex', alignItems: 'center',
        padding: '0 8px 0 24px', gap: 6,
        background: isActive ? 'var(--color-bg-selected)' : hovered ? 'var(--color-bg-hover)' : 'transparent',
        boxShadow: isActive ? 'inset 2px 0 0 var(--color-accent)' : 'none',
        cursor: 'pointer', fontSize: 13, height: 22, boxSizing: 'border-box',
      }}
      title={item.relPath}
    >
      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
        <span style={{
          color: isActive ? 'var(--color-text-active)' : 'var(--color-text-primary)',
          fontWeight: isActive ? 600 : 400,
        }}>
          {fileName}
        </span>
        {dirPart && (
          <span style={{ color: 'var(--color-text-secondary)', marginLeft: 5, fontSize: 11 }}>{dirPart}</span>
        )}
      </span>

      {hovered ? (
        <div style={{ display: 'flex', gap: 1, flexShrink: 0 }} onClick={e => e.stopPropagation()}>
          <IconButton onClick={handleDiscard} title="Discard Changes" style={FILE_ROW_ACTION_STYLE}>↺</IconButton>
          <IconButton
            onClick={e => { e.stopPropagation(); onAction(item.relPath); }}
            title={actionTitle}
            style={FILE_ROW_ACTION_STYLE}
          >
            {actionIcon}
          </IconButton>
        </div>
      ) : (
        <span style={{ color, fontSize: 11, fontWeight: 700, width: 14, textAlign: 'center', flexShrink: 0 }}>
          {label}
        </span>
      )}
    </div>
  );
}

function ChangeSection({ title, items, activeFilePath, actionIcon, actionTitle, onAction, onDiscard, onOpen }: {
  title: string; items: GitChange[];
  activeFilePath?: string | null;
  actionIcon: string; actionTitle: string;
  onAction: (relPath: string) => void;
  onDiscard: (relPath: string, isUntracked: boolean) => void;
  onOpen: (absPath: string) => void;
}) {
  const [open, setOpen] = useState(true);
  if (items.length === 0) return null;
  const normalizedActive = activeFilePath?.replace(/\\/g, '/') ?? null;
  return (
    <div>
      <SectionHeader open={open} onToggle={() => setOpen(v => !v)} title={title} count={items.length} />
      {open && items.map(item => (
        <FileRow
          key={item.relPath} item={item}
          isActive={normalizedActive !== null && item.path.replace(/\\/g, '/') === normalizedActive}
          actionIcon={actionIcon} actionTitle={actionTitle}
          onAction={onAction} onDiscard={onDiscard} onOpen={onOpen}
        />
      ))}
    </div>
  );
}

// ─── branch rows ──────────────────────────────────────────────────────────────

function BranchRow({ name, isCurrent, upstream, onClick, onOpenGithub }: {
  name: string; isCurrent: boolean; upstream?: string | null;
  onClick?: () => void;
  onOpenGithub?: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const clickable = !!onClick && !isCurrent;
  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={clickable ? onClick : undefined}
      title={clickable ? `Switch to '${name}'` : name}
      style={{
        display: 'flex', alignItems: 'center', gap: 6,
        padding: '3px 8px 3px 24px',
        cursor: clickable ? 'pointer' : 'default',
        background: hovered && clickable ? 'var(--color-bg-hover)' : 'transparent',
        fontSize: 13, minHeight: 22,
      }}
    >
      <span style={{
        fontSize: 9, width: 10, textAlign: 'center', flexShrink: 0,
        color: isCurrent ? 'var(--color-accent)' : 'transparent',
      }}>●</span>
      <span style={{
        flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: isCurrent ? 'var(--color-text-active)' : 'var(--color-text-primary)',
        fontWeight: isCurrent ? 600 : 400,
      }}>
        {name}
      </span>
      {upstream && (
        <span style={{ fontSize: 10, color: 'var(--color-text-secondary)', flexShrink: 0 }}>
          {upstream}
        </span>
      )}
      {onOpenGithub && hovered && (
        <IconButton
          onClick={e => {
            e.stopPropagation();
            onOpenGithub();
          }}
          title="Open on GitHub"
          style={{ fontSize: 12, width: 18, height: 18, flexShrink: 0, color: 'var(--color-text-secondary)' }}
        >
          ↗
        </IconButton>
      )}
    </div>
  );
}

function LocalBranchesSection({ branches, onCheckout }: {
  branches: GitBranchInfo[]; onCheckout: (name: string) => void;
}) {
  const [open, setOpen] = useState(true);
  if (branches.length === 0) return null;
  return (
    <div>
      <SectionHeader open={open} onToggle={() => setOpen(v => !v)} title="Local Branches" count={branches.length} />
      {open && branches.map(b => (
        <BranchRow
          key={b.name} name={b.name} isCurrent={b.isCurrent}
          upstream={b.upstream}
          onClick={b.isCurrent ? undefined : () => onCheckout(b.name)}
        />
      ))}
    </div>
  );
}

function RemoteBranchesSection({ branches, onCheckout }: {
  branches: { name: string; shortHash: string }[];
  onCheckout: (name: string) => void;
}) {
  const [open, setOpen] = useState(false); // collapsed by default
  if (branches.length === 0) return null;

  const handleOpenGithub = async (branchName: string) => {
    try {
      const { githubUrl } = await fetchRefGithubUrl(branchName);
      if (githubUrl) window.open(githubUrl, '_blank', 'noopener,noreferrer');
    } catch { /* ignore */ }
  };

  return (
    <div>
      <SectionHeader open={open} onToggle={() => setOpen(v => !v)} title="Remote Branches" count={branches.length} />
      {open && branches.map(b => {
        const localName = b.name.split('/')?.slice(1).join('/') ?? b.name;
        return (
          <BranchRow
            key={b.name} name={b.name} isCurrent={false}
            onClick={localName ? () => onCheckout(localName) : undefined}
            onOpenGithub={() => handleOpenGithub(b.name)}
          />
        );
      })}
    </div>
  );
}

// ─── commit history ───────────────────────────────────────────────────────────

function CommitRow({ commit, onCheckout, onSelect }: {
  commit: GitCommit;
  onCheckout: (hash: string, shortHash: string) => void;
  onSelect?: (hash: string) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const isHead = commit.refs.includes('HEAD');
  const displayRefs = commit.refs.filter(r => r !== 'HEAD');
  const clickable = !isHead;

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={clickable ? () => onSelect?.(commit.hash) : undefined}
      title={clickable ? `Inspect commit ${commit.shortHash}` : 'Current HEAD'}
      style={{
        position: 'relative',
        padding: '5px 8px 5px 12px',
        borderBottom: '1px solid rgba(255,255,255,0.04)',
        cursor: clickable ? 'pointer' : 'default',
        background: hovered && clickable ? 'var(--color-bg-hover)' : 'transparent',
      }}
    >
      {/* hash + date */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{
          fontSize: 10, flexShrink: 0,
          color: isHead ? 'var(--color-accent)' : 'var(--color-text-secondary)',
        }}>
          {isHead ? '●' : '○'}
        </span>
        <span style={{
          fontFamily: 'var(--font-mono)', fontSize: 11,
          color: 'var(--color-text-secondary)', flexShrink: 0,
        }}>
          {commit.shortHash}
        </span>
        <span style={{ flex: 1 }} />
        {/* Checkout button — appears on hover for non-HEAD commits */}
        {hovered && clickable ? (
          <button
            onClick={e => { e.stopPropagation(); onCheckout(commit.hash, commit.shortHash); }}
            title={`Checkout commit ${commit.shortHash} (detached HEAD)`}
            style={{
              fontSize: 10, padding: '1px 6px', flexShrink: 0,
              background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)',
              border: 'none', borderRadius: 'var(--radius-xs)',
              cursor: 'pointer', lineHeight: '16px',
            }}
          >
            ⎇
          </button>
        ) : (
          <span style={{ fontSize: 10, color: 'var(--color-text-secondary)', flexShrink: 0 }}>
            {commit.relativeDate}
          </span>
        )}
      </div>
      {/* message */}
      <div style={{
        fontSize: 12, paddingLeft: 16, marginTop: 1,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: 'var(--color-text-primary)',
      }}
        title={commit.message}
      >
        {commit.message}
      </div>
      {displayRefs.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, paddingLeft: 16, marginTop: 3 }}>
          {displayRefs.map(r => <RefBadge key={r} name={r} />)}
        </div>
      )}
    </div>
  );
}

function HistorySection({ commits, onCheckout, onSelect }: {
  commits: GitCommit[];
  onCheckout: (hash: string, shortHash: string) => void;
  onSelect?: (hash: string) => void;
}) {
  const [open, setOpen] = useState(true);
  if (commits.length === 0) return null;
  return (
    <div>
      <SectionHeader open={open} onToggle={() => setOpen(v => !v)} title="History" count={commits.length} />
      {open && commits.map(c => <CommitRow key={c.hash} commit={c} onCheckout={onCheckout} onSelect={onSelect} />)}
    </div>
  );
}

// ─── confirm dialog overlay ───────────────────────────────────────────────────

function ConfirmDialogOverlay({ dialog }: { dialog: ConfirmDialog }) {
  if (!dialog.type) return null;

  const isStash = dialog.type === 'stash';
  const confirmLabel = isStash ? 'Stash & Switch' : 'Checkout';

  return (
    <div style={{
      position: 'absolute', inset: 0, zIndex: 200,
      background: 'rgba(0,0,0,0.55)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: 16,
    }}>
      <div style={{
        background: 'var(--color-bg-sidebar)',
        border: '1px solid var(--color-border)',
        borderRadius: 6,
        padding: '16px 16px 12px',
        width: '100%',
        boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
      }}>
        <div style={{
          fontSize: 12, color: 'var(--color-text-primary)',
          whiteSpace: 'pre-wrap', lineHeight: 1.6, marginBottom: 14,
        }}>
          {dialog.message}
        </div>
        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
          <button
            onClick={dialog.onCancel}
            style={{
              padding: '4px 12px', fontSize: 12,
              background: 'transparent', color: 'var(--color-text-primary)',
              border: '1px solid var(--color-border)', borderRadius: 'var(--radius-pill)', cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          <button
            onClick={dialog.onConfirm}
            style={{
              padding: '4px 12px', fontSize: 12, fontWeight: 600,
              background: 'var(--tone-primary-bg)', color: 'var(--tone-primary-fg)',
              border: 'none', borderRadius: 'var(--radius-pill)', cursor: 'pointer',
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── main panel ───────────────────────────────────────────────────────────────

export function SourceControlPanel({ workspacePath, activeFilePath, onFileOpen, pendingCommitMessage, onPendingCommitMessageApplied, onCommitSelect }: { workspacePath: string | null; activeFilePath?: string | null; onFileOpen: (absPath: string) => void; pendingCommitMessage?: string | null; onPendingCommitMessageApplied?: () => void; onCommitSelect?: (hash: string) => void }) {
  const sc = useSourceControl(workspacePath);
  const [pullMenuOpen, setPullMenuOpen] = useState(false);

  useEffect(() => {
    if (pendingCommitMessage) {
      sc.setCommitMessage(pendingCommitMessage);
      onPendingCommitMessageApplied?.();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingCommitMessage]);
  const canCommit = sc.staged.length > 0 && sc.commitMessage.trim().length > 0 && !sc.loading;
  const hasChanges = sc.staged.length > 0 || sc.unstaged.length > 0;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (canCommit) sc.commit();
    }
  };

  const pushIcon = sc.pushStatus === 'pushing' ? '…'
    : sc.pushStatus === 'success' ? '✓'
    : sc.pushStatus === 'error' ? '!'
    : '↑';

  const pushColor = sc.pushStatus === 'success' ? 'var(--tone-success-fg)'
    : sc.pushStatus === 'error' ? 'var(--color-error)'
    : 'var(--color-text-secondary)';

  const pullIcon = sc.pullStatus === 'pulling' ? '…'
    : sc.pullStatus === 'success' ? '✓'
    : sc.pullStatus === 'error' ? '!'
    : '↓';

  const pullColor = sc.pullStatus === 'success' ? 'var(--tone-success-fg)'
    : sc.pullStatus === 'error' ? 'var(--color-error)'
    : 'var(--color-text-secondary)';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', position: 'relative' }}>
      <ConfirmDialogOverlay dialog={sc.confirmDialog} />
      {/* ── header ── */}
      <div style={{
        height: 'var(--sidebar-header-height)',
        display: 'flex', alignItems: 'center',
        padding: '0 12px',
        background: 'var(--color-bg-tab-inactive)',
        flexShrink: 0, gap: 6,
      }}>
        <span style={{
          fontSize: 11, fontWeight: 700, letterSpacing: '0.08em',
          textTransform: 'uppercase', flex: 1,
        }}>
          Source Control
        </span>
        {sc.branch && (
          <>
            <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--color-text-secondary)' }}>
              <BranchSvg />
              {sc.branch}
            </span>
            <div style={{ position: 'relative' }}>
              <IconButton
                onClick={() => setPullMenuOpen(o => !o)}
                title={
                  sc.pullStatus === 'error' ? `Failed: ${sc.pullError}`
                  : sc.pullStatus === 'success' ? 'Done!'
                  : 'Pull / fetch from remote'
                }
                disabled={sc.pullStatus === 'pulling'}
                style={{ color: pullColor, fontSize: 15, width: 22, height: 22 }}
              >
                {pullIcon}
              </IconButton>
              {pullMenuOpen && (
                <>
                  <div
                    onClick={() => setPullMenuOpen(false)}
                    style={{ position: 'fixed', inset: 0, zIndex: 99 }}
                  />
                  <div style={{
                    position: 'absolute', top: '100%', right: 0, marginTop: 4, zIndex: 100,
                    minWidth: 200, padding: 4,
                    background: 'var(--color-bg-sidebar)',
                    border: '1px solid var(--color-border)', borderRadius: 4,
                    boxShadow: 'var(--shadow-md)',
                  }}>
                    {[
                      {
                        label: 'Pull (rebase)',
                        hint: hasChanges ? 'Workspace must be clean' : 'origin HEAD',
                        disabled: hasChanges,
                        run: () => sc.pull('pull'),
                      },
                      {
                        label: 'Fetch tags',
                        hint: 'git fetch --tags',
                        disabled: false,
                        run: () => sc.pull('fetchTags'),
                      },
                    ].map(item => (
                      <button
                        key={item.label}
                        disabled={item.disabled}
                        onClick={() => { setPullMenuOpen(false); item.run(); }}
                        style={{
                          display: 'flex', width: '100%', justifyContent: 'space-between', gap: 12,
                          padding: '4px 8px', fontSize: 12, textAlign: 'left',
                          background: 'none', border: 'none', borderRadius: 3,
                          color: 'var(--color-text-primary, inherit)',
                          cursor: item.disabled ? 'default' : 'pointer',
                          opacity: item.disabled ? 0.5 : 1,
                        }}
                        onMouseEnter={e => { if (!item.disabled) e.currentTarget.style.background = 'var(--color-bg-hover)'; }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
                      >
                        <span>{item.label}</span>
                        <span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>{item.hint}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            <IconButton
              onClick={() => sc.push()}
              title={
                sc.pushStatus === 'error' ? `Push failed: ${sc.pushError}`
                : sc.pushStatus === 'success' ? 'Pushed!'
                : 'Push to remote (origin HEAD)'
              }
              disabled={sc.pushStatus === 'pushing'}
              style={{ color: pushColor, fontSize: 15, width: 22, height: 22 }}
            >
              {pushIcon}
            </IconButton>
          </>
        )}
      </div>

      {/* ── body ── */}
      <div style={{ flex: 1, overflow: 'auto', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {!workspacePath ? (
          <EmptyState>Open a folder to use source control.</EmptyState>
        ) : !sc.loaded ? (
          <EmptyState>Loading…</EmptyState>
        ) : !sc.branch ? (
          <EmptyState>Not a git repository.</EmptyState>
        ) : (
          <>
            {/* commit area */}
            <div style={{ padding: '8px 8px 0', flexShrink: 0 }}>
              <textarea
                value={sc.commitMessage}
                onChange={e => sc.setCommitMessage(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Message (Ctrl+Enter to commit)"
                rows={3}
                style={{
                  width: '100%', background: 'var(--color-bg-workbench)',
                  border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)',
                  color: 'var(--color-text-primary)', fontSize: 12, lineHeight: 1.45,
                  padding: '8px 10px', resize: 'vertical', boxSizing: 'border-box',
                  fontFamily: 'var(--font-ui)', outline: 'none', display: 'block',
                  transition: 'border-color var(--transition-fast), box-shadow var(--transition-fast)',
                }}
              />
              <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                <button
                  onClick={sc.commit}
                  disabled={!canCommit}
                  style={{
                    flex: 1, padding: '6px 14px', fontSize: 12, fontWeight: 600,
                    background: canCommit ? 'var(--tone-primary-bg)' : 'var(--color-bg-hover)',
                    color: canCommit ? 'var(--tone-primary-fg)' : 'var(--color-text-secondary)',
                    border: 'none', borderRadius: 'var(--radius-pill)',
                    boxShadow: canCommit ? 'var(--shadow-sm)' : 'none',
                    transition: 'background var(--transition-fast), box-shadow var(--transition-fast)',
                    cursor: canCommit ? 'pointer' : 'default',
                  }}
                >
                  {sc.loading ? 'Committing…' : 'Commit'}
                </button>
                {sc.unstaged.length > 0 && (
                  <button
                    onClick={sc.stageAllChanges}
                    title="Stage all changes"
                    style={{
                      padding: '6px 14px', fontSize: 12,
                      background: 'var(--tone-neutral-bg)', color: 'var(--tone-neutral-fg)',
                      border: 'none', borderRadius: 'var(--radius-pill)',
                      transition: 'background var(--transition-fast)',
                      cursor: 'pointer', whiteSpace: 'nowrap',
                    }}
                  >
                    Stage All
                  </button>
                )}
              </div>
            </div>

            {/* working tree changes */}
            <div style={{ marginTop: 8 }}>
              {!hasChanges && (
                <div style={{ padding: '4px 16px 8px', color: 'var(--color-text-secondary)', fontSize: 12 }}>
                  No changes in working tree.
                </div>
              )}
              <ChangeSection
                title="Staged Changes" items={sc.staged}
                activeFilePath={activeFilePath}
                actionIcon="−" actionTitle="Unstage Changes"
                onAction={sc.unstage}
                onDiscard={relPath => sc.discard(relPath, false)}
                onOpen={onFileOpen}
              />
              <ChangeSection
                title="Changes" items={sc.unstaged}
                activeFilePath={activeFilePath}
                actionIcon="+" actionTitle="Stage Changes"
                onAction={sc.stage}
                onDiscard={(relPath, isUntracked) => sc.discard(relPath, isUntracked)}
                onOpen={onFileOpen}
              />
            </div>

            {/* tonal spacing between working tree changes and repository metadata */}
            <div aria-hidden="true" style={{ height: 8, marginTop: 4, background: 'var(--color-bg-subtler)' }} />

            {/* branch tree */}
            <div style={{ marginTop: 4 }}>
              <LocalBranchesSection branches={sc.localBranches} onCheckout={sc.checkout} />
              <RemoteBranchesSection branches={sc.remoteBranches} onCheckout={sc.checkout} />
            </div>

            {/* commit history */}
            <div style={{ marginTop: 4 }}>
              <HistorySection commits={sc.commits} onCheckout={sc.checkoutCommit} onSelect={onCommitSelect} />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function BranchSvg() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
      <path d="M6 3a3 3 0 1 1 0 6 3 3 0 0 1 0-6zm0 2a1 1 0 1 0 0 2 1 1 0 0 0 0-2zM6 15a3 3 0 1 1 0 6 3 3 0 0 1 0-6zm0 2a1 1 0 1 0 0 2 1 1 0 0 0 0-2zm12-11a3 3 0 1 1 0 6 3 3 0 0 1 0-6zm0 2a1 1 0 1 0 0 2 1 1 0 0 0 0-2z" />
      <path d="M6 8v8M18 8v2a4 4 0 0 1-4 4H9" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" />
    </svg>
  );
}
