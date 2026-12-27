import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Globe, User } from 'lucide-react';
import type { DiffFile, DiffLine, WorkingDiff, WorkingDiffWriter } from '../../api/files';
import { RoleAvatar } from '../settings/RoleAvatar';
import { RobotIcon } from '../right/AgentTree';

export interface RevealToolCallDetail {
  conversationId: string;
  rootConversationId?: string;
  toolCallId: string;
}

function writerColor(writer: WorkingDiffWriter | undefined): string {
  if (!writer) return 'transparent';
  if (writer.runtime === 'claude-code') return 'var(--color-claude-code)';
  if (writer.runtime === 'antigravity') return 'var(--color-antigravity)';
  if (writer.kind === 'user') return 'var(--color-accent)';
  if (writer.kind === 'external' || writer.kind === 'base') return 'var(--color-text-secondary)';
  return '#4ec9b0';
}

function writerChipBg(writer: WorkingDiffWriter | undefined): string {
  if (!writer) return 'var(--tone-neutral-bg)';
  if (writer.runtime === 'claude-code') return 'var(--color-claude-code-bg)';
  if (writer.runtime === 'antigravity') return 'var(--color-antigravity-bg)';
  if (writer.kind === 'user') return 'var(--tone-accent-bg)';
  if (writer.kind === 'external' || writer.kind === 'base') return 'var(--tone-neutral-bg)';
  return 'rgba(78, 201, 176, 0.14)';
}

function WriterIcon({ writer }: { writer: WorkingDiffWriter }) {
  if (writer.roleId) return <RoleAvatar roleId={writer.roleId} size={12} />;
  if (writer.kind === 'user') return <User size={12} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />;
  if (writer.kind === 'external' || writer.kind === 'base') {
    return <Globe size={11} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0 }} />;
  }
  return <RobotIcon size={12} />;
}

interface HunkWriterGroup {
  writerId: string;
  writer: WorkingDiffWriter;
  count: number;
  overLabels: string[];
  ambiguous: boolean;
}

function groupHunkWriters(
  lines: readonly DiffLine[],
  writers: Readonly<Record<string, WorkingDiffWriter>> | undefined,
): HunkWriterGroup[] {
  if (!writers) return [];
  const map = new Map<string, { count: number; overLabels: Set<string>; ambiguous: boolean }>();
  for (const line of lines) {
    if ((line.type !== 'add' && line.type !== 'del') || !line.writer || line.writer === 'base') continue;
    let entry = map.get(line.writer);
    if (!entry) {
      entry = { count: 0, overLabels: new Set(), ambiguous: false };
      map.set(line.writer, entry);
    }
    entry.count += 1;
    if (line.ambiguous) entry.ambiguous = true;
    if (line.over) {
      for (const prevId of line.over) {
        const prevLabel = writers[prevId]?.label;
        if (prevLabel) entry.overLabels.add(prevLabel);
      }
    }
  }

  return Array.from(map.entries())
    .map(([writerId, info]) => {
      const writer = writers[writerId] ?? { kind: 'external' as const, label: 'External' };
      return {
        writerId,
        writer,
        count: info.count,
        overLabels: Array.from(info.overLabels),
        ambiguous: info.ambiguous || Boolean(writer.ambiguous),
      };
    })
    .sort((a, b) => b.count - a.count || a.writer.label.localeCompare(b.writer.label));
}

function formatLineAttributionTooltip(
  line: DiffLine,
  writers: Readonly<Record<string, WorkingDiffWriter>> | undefined,
): string | null {
  if (!writers || !line.writer || line.writer === 'base') return null;
  const writer = writers[line.writer];
  if (!writer) return null;
  let text = writer.label;
  if (line.over?.length) {
    const prevLabels = line.over
      .map(id => writers[id]?.label)
      .filter((l): l is string => Boolean(l));
    if (prevLabels.length > 0) {
      text += `, over ${prevLabels.join(', ')}`;
    }
  }
  if (line.ambiguous || writer.ambiguous) {
    text += ` (may include changes by ${writer.ambiguousWith ?? 'another agent'})`;
  }
  return text;
}

/**
 * Diff Mode (Settings → Editor → View mode): every uncommitted change in the workspace against
 * git HEAD in one scrollable view, showing only the hunks. Each file collapses. Clicking a line
 * opens that file at that line in File Mode for editing.
 */

export interface ChangesViewHandle {
  /** The diff of the file at the top of the view, as text, for the assistant's visual context. */
  getVisibleContext: () => string | null;
}

export interface ChangesFocus {
  /** Workspace-relative path. */
  path: string;
  line?: number;
  /** Changes on every request, so asking for the same place twice scrolls again. */
  key: number;
}

const STATUS: Record<DiffFile['status'], { letter: string; tone: string; label: string }> = {
  modified: { letter: 'M', tone: 'warning', label: 'Modified' },
  added: { letter: 'A', tone: 'success', label: 'New file' },
  deleted: { letter: 'D', tone: 'error', label: 'Deleted' },
  renamed: { letter: 'R', tone: 'accent', label: 'Renamed' },
};

const MAX_CONTEXT_CHARS = 6000;

/** The file line a diff row opens: its own new-side line, or for a deletion the line that follows it. */
export function lineToOpen(lines: readonly DiffLine[], index: number, hunkNewStart: number): number {
  for (let i = index; i < lines.length; i++) {
    const line = lines[i].newLine;
    if (line !== undefined) return line;
  }
  for (let i = index - 1; i >= 0; i--) {
    const line = lines[i].newLine;
    if (line !== undefined) return line;
  }
  return Math.max(1, hunkNewStart);
}

export function diffFileAsText(file: DiffFile): string {
  const head = `Uncommitted changes to ${file.path} (${STATUS[file.status].label.toLowerCase()}) against git HEAD:`;
  if (file.binary) return `${head}\n(binary file)`;
  const body = file.hunks.map(h => [h.header, ...h.lines.map(l => `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`)].join('\n')).join('\n');
  const text = `${head}\n${body}`;
  return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}\n… (diff truncated)` : text;
}

export const ChangesView = forwardRef<ChangesViewHandle, {
  diff: WorkingDiff;
  focus: ChangesFocus | null;
  onOpenLine: (path: string, line: number) => void;
}>(function ChangesView({ diff, focus, onOpenLine }, ref) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [flash, setFlash] = useState<{ path: string; line: number } | null>(null);
  const additions = diff.files.reduce((sum, f) => sum + f.additions, 0);
  const deletions = diff.files.reduce((sum, f) => sum + f.deletions, 0);

  useImperativeHandle(ref, () => ({
    getVisibleContext: () => {
      const container = containerRef.current;
      if (!container || !diff.files.length) return null;
      const top = container.getBoundingClientRect().top;
      const sections = [...container.querySelectorAll<HTMLElement>('[data-diff-file]')];
      const visible = sections.find(s => s.getBoundingClientRect().bottom > top + 1) ?? sections[0];
      const file = diff.files.find(f => f.path === visible?.dataset.diffFile) ?? diff.files[0];
      return diffFileAsText(file);
    },
  }), [diff]);

  // Scroll to a file (expanding it) and, when given, the row nearest a line.
  useEffect(() => {
    if (!focus) return;
    setCollapsed(prev => {
      if (!prev.has(focus.path)) return prev;
      const next = new Set(prev);
      next.delete(focus.path);
      return next;
    });
    const frame = requestAnimationFrame(() => {
      const container = containerRef.current;
      if (!container) return;
      const section = [...container.querySelectorAll<HTMLElement>('[data-diff-file]')].find(el => el.dataset.diffFile === focus.path);
      if (!section) return;
      let target: HTMLElement = section;
      if (focus.line !== undefined) {
        const rows = [...section.querySelectorAll<HTMLElement>('[data-new-line]')];
        const nearest = rows.reduce<{ row: HTMLElement; distance: number } | null>((best, row) => {
          const distance = Math.abs(Number(row.dataset.newLine) - focus.line!);
          return !best || distance < best.distance ? { row, distance } : best;
        }, null);
        if (nearest) {
          target = nearest.row;
          setFlash({ path: focus.path, line: Number(nearest.row.dataset.newLine) });
        }
      }
      target.scrollIntoView({ block: target === section ? 'start' : 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), 2000);
    return () => clearTimeout(timer);
  }, [flash]);

  const toggle = (path: string) => setCollapsed(prev => {
    const next = new Set(prev);
    if (next.has(path)) next.delete(path); else next.add(path);
    return next;
  });

  const toolbarButton: React.CSSProperties = { background: 'none', border: '1px solid var(--color-border)', borderRadius: 4, padding: '1px 8px', fontSize: 11, color: 'var(--color-text-secondary)', cursor: 'pointer' };

  return (
    <div ref={containerRef} data-testid="changes-view" style={{ height: '100%', overflow: 'auto', background: 'var(--color-bg-editor)', fontSize: 12 }}>
      <div style={{ position: 'sticky', top: 0, zIndex: 2, display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', background: 'var(--color-bg-editor)', borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-secondary)', fontSize: 11 }}>
        <span style={{ flex: 1 }}>
          {diff.files.length
            ? <>{diff.files.length} file{diff.files.length === 1 ? '' : 's'} changed since HEAD · <span style={{ color: 'var(--tone-success-fg)' }}>+{additions}</span> <span style={{ color: 'var(--tone-error-fg)' }}>−{deletions}</span>{diff.truncated ? ' · large diff, some files shortened' : ''}</>
            : 'No uncommitted changes since HEAD.'}
        </span>
        {diff.files.length > 0 && (
          <>
            <button type="button" style={toolbarButton} onClick={() => setCollapsed(new Set(diff.files.map(f => f.path)))}>Collapse all</button>
            <button type="button" style={toolbarButton} onClick={() => setCollapsed(new Set())}>Expand all</button>
          </>
        )}
      </div>

      {diff.files.map(file => {
        const status = STATUS[file.status];
        const isCollapsed = collapsed.has(file.path);
        const canOpen = file.status !== 'deleted' && !file.binary;
        return (
          // scrollMarginTop keeps a jumped-to file below the sticky summary bar.
          <section key={file.path} data-diff-file={file.path} style={{ borderBottom: '1px solid var(--color-border)', scrollMarginTop: 29 }}>
            <button
              type="button"
              onClick={() => toggle(file.path)}
              aria-expanded={!isCollapsed}
              style={{ position: 'sticky', top: 29, zIndex: 1, width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '5px 12px',
                // Opaque: the subtle tone is translucent, and hunks scroll underneath this bar.
                background: 'linear-gradient(var(--color-bg-subtle), var(--color-bg-subtle)), var(--color-bg-editor)', border: 'none', borderBottom: isCollapsed ? 'none' : '1px solid var(--color-border)', cursor: 'pointer', color: 'var(--color-text-primary)', textAlign: 'left', fontSize: 12 }}
            >
              <span style={{ width: 10, color: 'var(--color-text-secondary)' }}>{isCollapsed ? '▸' : '▾'}</span>
              <span title={status.label} style={{ width: 16, textAlign: 'center', borderRadius: 3, fontSize: 10, fontWeight: 700, background: `var(--tone-${status.tone}-bg)`, color: `var(--tone-${status.tone}-fg)` }}>{status.letter}</span>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--font-mono, monospace)' }}>
                {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
              </span>
              <span style={{ fontSize: 11, color: 'var(--tone-success-fg)' }}>+{file.additions}</span>
              <span style={{ fontSize: 11, color: 'var(--tone-error-fg)' }}>−{file.deletions}</span>
            </button>

            {!isCollapsed && (
              <div style={{ overflowX: 'auto', fontFamily: "'Cascadia Code', 'Fira Code', 'JetBrains Mono', Menlo, monospace" }}>
                {file.binary && <div style={{ padding: '6px 12px', color: 'var(--color-text-secondary)' }}>Binary file not shown.</div>}
                {!file.binary && file.hunks.length === 0 && (
                  <div style={{ padding: '6px 12px', color: 'var(--color-text-secondary)' }}>
                    {file.status === 'renamed' ? 'Renamed without content changes.' : 'Diff not shown (too large).'}
                  </div>
                )}
                {file.hunks.map((hunk, h) => {
                  const chips = groupHunkWriters(hunk.lines, diff.writers);
                  return (
                    <div key={h}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '2px 12px', color: 'var(--tone-accent-fg)', background: 'var(--tone-accent-bg)' }}>
                        <span style={{ whiteSpace: 'pre' }}>{hunk.header}</span>
                        {chips.length > 0 && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', marginLeft: 'auto', fontFamily: 'var(--font-ui, sans-serif)' }}>
                            {chips.map(chip => {
                              const color = writerColor(chip.writer);
                              const bg = writerChipBg(chip.writer);
                              const clickable = chip.writer.kind !== 'user'
                                && chip.writer.kind !== 'external'
                                && chip.writer.kind !== 'base'
                                && Boolean(chip.writer.conversationId)
                                && Boolean(chip.writer.toolCallId);
                              const tooltipParts = [
                                `${chip.writer.label} (${chip.count} line${chip.count === 1 ? '' : 's'})`,
                                ...(chip.overLabels.length > 0 ? [`over ${chip.overLabels.join(', ')}`] : []),
                                ...(chip.ambiguous ? [`may include changes by ${chip.writer.ambiguousWith ?? 'another agent'}`] : []),
                                ...(clickable ? ['Click to view tool call in chat'] : []),
                              ];
                              const chipStyle: React.CSSProperties = {
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '1px 7px',
                                borderRadius: 'var(--radius-pill, 999px)',
                                fontSize: 10.5,
                                fontWeight: 600,
                                lineHeight: 1.4,
                                background: bg,
                                color,
                                border: 'none',
                                cursor: clickable ? 'pointer' : 'default',
                                textDecoration: chip.ambiguous ? 'underline dotted' : 'none',
                              };
                              if (clickable) {
                                return (
                                  <button
                                    key={chip.writerId}
                                    type="button"
                                    data-attribution-chip={chip.writerId}
                                    data-ambiguous={chip.ambiguous ? 'true' : undefined}
                                    title={tooltipParts.join(' · ')}
                                    onClick={e => {
                                      e.stopPropagation();
                                      window.dispatchEvent(new CustomEvent<RevealToolCallDetail>('iodine:reveal-tool-call', {
                                        detail: {
                                          conversationId: chip.writer.conversationId!,
                                          rootConversationId: chip.writer.rootConversationId,
                                          toolCallId: chip.writer.toolCallId!,
                                        },
                                      }));
                                    }}
                                    style={chipStyle}
                                  >
                                    <WriterIcon writer={chip.writer} />
                                    <span>{chip.writer.label} ×{chip.count}</span>
                                  </button>
                                );
                              }
                              return (
                                <span
                                  key={chip.writerId}
                                  data-attribution-chip={chip.writerId}
                                  data-ambiguous={chip.ambiguous ? 'true' : undefined}
                                  title={tooltipParts.join(' · ')}
                                  style={chipStyle}
                                >
                                  <WriterIcon writer={chip.writer} />
                                  <span>{chip.writer.label} ×{chip.count}</span>
                                </span>
                              );
                            })}
                          </span>
                        )}
                      </div>
                      {hunk.lines.map((line, i) => {
                        const open = canOpen ? lineToOpen(hunk.lines, i, hunk.newStart) : null;
                        const flashed = flash?.path === file.path && line.newLine !== undefined && flash.line === line.newLine;
                        const lineWriter = line.writer && line.writer !== 'base' ? diff.writers?.[line.writer] : undefined;
                        const stripColor = lineWriter ? writerColor(lineWriter) : 'transparent';
                        const isAmbiguous = Boolean(line.ambiguous || lineWriter?.ambiguous);
                        const attrTip = formatLineAttributionTooltip(line, diff.writers);
                        const openTip = open === null ? null : `Edit ${file.path} at line ${open}`;
                        const lineTitle = [attrTip, openTip].filter(Boolean).join(' · ') || undefined;
                        return (
                          <div
                            key={i}
                            data-new-line={line.newLine}
                            data-line-writer={line.writer && line.writer !== 'base' ? line.writer : undefined}
                            data-line-ambiguous={isAmbiguous ? 'true' : undefined}
                            onClick={open === null ? undefined : () => onOpenLine(file.path, open)}
                            title={lineTitle}
                            style={{
                              display: 'flex',
                              whiteSpace: 'pre',
                              scrollMarginTop: 60,
                              cursor: open === null ? 'default' : 'pointer',
                              borderLeftWidth: 3,
                              borderLeftStyle: isAmbiguous ? 'dotted' : 'solid',
                              borderLeftColor: stripColor,
                              background: flashed ? 'var(--tone-accent-bg)' : line.type === 'add' ? 'var(--tone-success-bg)' : line.type === 'del' ? 'var(--tone-error-bg)' : 'transparent',
                            }}
                          >
                            <span style={{ width: 44, flexShrink: 0, textAlign: 'right', paddingRight: 6, color: 'var(--color-text-secondary)', opacity: 0.7, userSelect: 'none' }}>{line.oldLine ?? ''}</span>
                            <span style={{ width: 44, flexShrink: 0, textAlign: 'right', paddingRight: 6, color: 'var(--color-text-secondary)', opacity: 0.7, userSelect: 'none' }}>{line.newLine ?? ''}</span>
                            <span style={{ width: 16, flexShrink: 0, textAlign: 'center', userSelect: 'none', color: line.type === 'add' ? 'var(--tone-success-fg)' : line.type === 'del' ? 'var(--tone-error-fg)' : 'var(--color-text-secondary)' }}>
                              {line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}
                            </span>
                            <span style={{ paddingRight: 12, color: 'var(--color-text-primary)', textDecoration: isAmbiguous ? 'underline dotted' : undefined }}>{line.text}</span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
});
