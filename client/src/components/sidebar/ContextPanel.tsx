import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchConversations } from '../../api/conversations';
import { checkFilesExist } from '../../api/files';
import { extractAgentContextFiles, type AgentContextFile } from '../../utils/contextFiles';
import type { FileNode } from '../../types';

interface ContextPanelProps {
  workspacePath: string | null;
  activeFilePath: string | null;
  /** Bumped by the parent whenever conversations or files may have changed. */
  refreshKey: number;
  /** Absolute paths already pinned as Coding Assistant context chips. */
  contextPaths: ReadonlySet<string>;
  onOpenFile: (node: FileNode) => void;
  onAddToContext: (node: FileNode) => void;
}

function toNode(file: AgentContextFile): FileNode {
  return { name: file.relPath.split('/').pop() ?? file.relPath, path: file.path, type: 'file', children: null };
}

const badgeStyle: React.CSSProperties = {
  fontSize: 9,
  fontWeight: 600,
  letterSpacing: '0.04em',
  textTransform: 'uppercase',
  borderRadius: 'var(--radius-pill)',
  padding: '1px 6px',
  background: 'var(--tone-neutral-bg)',
  color: 'var(--tone-neutral-fg)',
  flexShrink: 0,
};

/** Files the agent edited or opened in past conversations that still exist. */
export function ContextPanel({ workspacePath, activeFilePath, refreshKey, contextPaths, onOpenFile, onAddToContext }: ContextPanelProps) {
  const [files, setFiles] = useState<AgentContextFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Ignore responses from superseded requests so a slow refresh can't overwrite a newer one.
  const requestIdRef = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++requestIdRef.current;
    if (!workspacePath) {
      setFiles([]);
      setError(null);
      return;
    }
    setLoading(true);
    try {
      const conversations = await fetchConversations(workspacePath);
      const candidates = extractAgentContextFiles(conversations, workspacePath);
      const existing = new Set(await checkFilesExist(candidates.map(f => f.relPath)));
      if (id !== requestIdRef.current) return;
      setFiles(candidates.filter(f => existing.has(f.relPath)));
      setError(null);
    } catch (err) {
      if (id !== requestIdRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load context files');
    } finally {
      if (id === requestIdRef.current) setLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => { void refresh(); }, [refresh, refreshKey]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div style={{
        height: 'var(--sidebar-header-height)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 12px',
        background: 'var(--color-bg-tab-inactive)',
        flexShrink: 0,
        gap: 6,
      }}>
        <span style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: '0.08em',
          color: 'var(--color-text-primary)',
          textTransform: 'uppercase',
          userSelect: 'none',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}>
          Context
        </span>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading || !workspacePath}
          title="Rescan past conversations"
          style={{ flexShrink: 0, background: 'transparent', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', padding: '1px 7px', fontSize: 11, color: 'var(--color-text-primary)', cursor: loading || !workspacePath ? 'default' : 'pointer', opacity: loading || !workspacePath ? 0.6 : 1 }}
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '4px 0' }}>
        {error ? (
          <div style={{ padding: 16, fontSize: 12, color: 'var(--color-error)' }}>{error}</div>
        ) : !workspacePath ? (
          <div style={{ padding: 16, fontSize: 12, color: 'var(--color-text-secondary)', fontStyle: 'italic', opacity: 0.6 }}>Open a folder to see context files.</div>
        ) : files.length === 0 && !loading ? (
          <div style={{ padding: 16, fontSize: 12, color: 'var(--color-text-secondary)', fontStyle: 'italic', opacity: 0.6 }}>
            No files edited or opened by the assistant in recent conversations.
          </div>
        ) : (
          files.map(file => {
            const isActive = file.path === activeFilePath;
            const inContext = contextPaths.has(file.path);
            const name = file.relPath.split('/').pop() ?? file.relPath;
            const dir = file.relPath.slice(0, file.relPath.length - name.length).replace(/\/$/, '');
            return (
              <div
                key={file.path}
                className="context-file-row"
                onClick={() => onOpenFile(toNode(file))}
                title={file.relPath}
                style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px 4px 12px', cursor: 'pointer', background: isActive ? 'var(--color-bg-hover)' : 'transparent' }}
                onMouseEnter={e => { if (!isActive) e.currentTarget.style.background = 'var(--color-bg-hover)'; }}
                onMouseLeave={e => { if (!isActive) e.currentTarget.style.background = 'transparent'; }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
                  {dir && <div style={{ fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--color-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.8 }}>{dir}</div>}
                </div>
                {file.edited && <span style={badgeStyle}>edited</span>}
                {file.opened && <span style={badgeStyle}>opened</span>}
                <button
                  type="button"
                  disabled={inContext}
                  onClick={e => { e.stopPropagation(); onAddToContext(toNode(file)); }}
                  title={inContext ? 'Already in chat context' : 'Add to chat context'}
                  style={{ background: inContext ? 'var(--tone-accent-bg)' : 'transparent', border: `1px solid ${inContext ? 'transparent' : 'var(--color-border)'}`, borderRadius: 'var(--radius-pill)', padding: '1px 7px', fontSize: 11, flexShrink: 0, color: inContext ? 'var(--tone-accent-fg)' : 'var(--color-text-primary)', cursor: inContext ? 'default' : 'pointer' }}
                >
                  {inContext ? 'In context' : '+ Context'}
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
