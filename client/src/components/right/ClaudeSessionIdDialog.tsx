import { useEffect, useState } from 'react';
import { fetchAntigravityStatus } from '../../api/antigravity';
import { claudeWithoutApiKey } from '../../utils/claudeCli';

export type ExternalSessionProvider = 'claude-code' | 'antigravity';

interface ClaudeSessionIdDialogProps {
  sessionId: string;
  provider?: ExternalSessionProvider;
  summary?: string;
  workspacePath?: string | null;
  onClose: () => void;
  onOpenInTerminal?: (command: string) => void;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildClaudeResumeCommand(
  sessionId: string,
  workspacePath?: string | null,
  provider: ExternalSessionProvider = 'claude-code',
  agyBin = 'agy',
): string {
  const baseCmd = provider === 'antigravity'
    ? `${agyBin} --conversation ${sessionId}`
    : `${claudeWithoutApiKey()} --resume ${sessionId}`;
  const trimmedWorkspace = workspacePath?.trim();
  if (trimmedWorkspace) {
    return `cd ${shellSingleQuote(trimmedWorkspace)} && ${baseCmd}`;
  }
  return baseCmd;
}

export function ClaudeSessionIdDialog({
  sessionId,
  provider = 'claude-code',
  summary,
  workspacePath,
  onClose,
  onOpenInTerminal,
}: ClaudeSessionIdDialogProps) {
  const [copiedField, setCopiedField] = useState<'id' | 'cmd' | null>(null);
  const isAgy = provider === 'antigravity';
  const colorVar = isAgy ? 'var(--color-antigravity)' : 'var(--color-claude-code)';
  const bgVar = isAgy ? 'var(--color-antigravity-bg)' : 'var(--color-claude-code-bg)';
  const borderVar = isAgy ? 'var(--color-antigravity-border)' : 'var(--color-claude-code-border)';
  const providerLabel = isAgy ? 'Antigravity CLI' : 'Claude Code';
  const idLabel = isAgy ? 'Conversation ID' : 'Session ID';
  // `agy` is often installed in ~/.gemini/bin without being on PATH; the server resolves it,
  // so use its absolute path in that case or both commands fail with "command not found".
  const [agyBin, setAgyBin] = useState('agy');
  useEffect(() => {
    if (!isAgy) return;
    let cancelled = false;
    fetchAntigravityStatus()
      .then(status => {
        if (!cancelled && status.installed && status.executablePath && status.onPath === false) {
          setAgyBin(shellSingleQuote(status.executablePath));
        }
      })
      .catch(() => { /* keep bare `agy` */ });
    return () => { cancelled = true; };
  }, [isAgy]);
  const terminalCommand = isAgy ? `${agyBin} --conversation ${sessionId}` : `${claudeWithoutApiKey()} --resume ${sessionId}`;
  const resumeCommand = buildClaudeResumeCommand(sessionId, workspacePath, provider, agyBin);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const copyText = async (text: string, field: 'id' | 'cmd') => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for environments without navigator.clipboard permissions.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      document.body.removeChild(ta);
    }
    setCopiedField(field);
    window.setTimeout(() => {
      setCopiedField(curr => (curr === field ? null : curr));
    }, 1800);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${providerLabel} Resume Session`}
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(0, 0, 0, 0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          width: '100%',
          maxWidth: 480,
          background: 'var(--color-bg-panel)',
          border: `1px solid ${borderVar}`,
          borderTop: `3px solid ${colorVar}`,
          borderRadius: 'var(--radius-lg, 12px)',
          boxShadow: 'var(--shadow-lg)',
          padding: '16px 18px',
          color: 'var(--color-text-primary)',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 8px',
                borderRadius: 999,
                fontSize: 11,
                fontWeight: 700,
                background: bgVar,
                border: `1px solid ${borderVar}`,
                color: colorVar,
                flexShrink: 0,
              }}
            >
              <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: colorVar }} />
              {providerLabel}
            </span>
            <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {summary || 'Resume Session'}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--color-text-secondary)',
              cursor: 'pointer',
              fontSize: 15,
              padding: '2px 6px',
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)' }}>{idLabel}</div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <code
              data-testid="claude-session-id-value"
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                padding: '6px 8px',
                borderRadius: 'var(--radius-sm, 6px)',
                background: 'var(--color-bg-sidebar)',
                border: '1px solid var(--color-border)',
                fontSize: 12,
                color: 'var(--color-text-primary)',
                userSelect: 'all',
              }}
            >
              {sessionId}
            </code>
            <button
              type="button"
              onClick={() => void copyText(sessionId, 'id')}
              style={{
                padding: '6px 10px',
                borderRadius: 'var(--radius-sm, 6px)',
                border: '1px solid var(--color-border)',
                background: 'var(--color-bg-sidebar)',
                color: 'var(--color-text-primary)',
                fontSize: 11,
                fontWeight: 600,
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              {copiedField === 'id' ? 'Copied!' : 'Copy ID'}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)' }}>Resume Command</div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <code
              data-testid="claude-resume-command-value"
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                padding: '6px 8px',
                borderRadius: 'var(--radius-sm, 6px)',
                background: 'var(--color-bg-sidebar)',
                border: '1px solid var(--color-border)',
                fontSize: 12,
                color: colorVar,
                userSelect: 'all',
              }}
            >
              {resumeCommand}
            </code>
            <button
              type="button"
              onClick={() => void copyText(resumeCommand, 'cmd')}
              style={{
                padding: '6px 10px',
                borderRadius: 'var(--radius-sm, 6px)',
                border: `1px solid ${borderVar}`,
                background: bgVar,
                color: colorVar,
                fontSize: 11,
                fontWeight: 600,
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              {copiedField === 'cmd' ? 'Copied!' : 'Copy Command'}
            </button>
          </div>
        </div>

        <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
          {isAgy
            ? 'Resume or audit this session interactively in the Antigravity CLI (`agy`) terminal (separate from Antigravity IDE). When you return to Iodine, new messages from that session are automatically picked up here.'
            : 'Resume this session in Claude Code console or IDE. When you return to Iodine, new messages from that session are automatically picked up here.'}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 }}>
          {onOpenInTerminal && (
            <button
              type="button"
              onClick={() => {
                onOpenInTerminal(terminalCommand);
                onClose();
              }}
              style={{
                padding: '6px 12px',
                borderRadius: 'var(--radius-sm, 6px)',
                border: `1px solid ${borderVar}`,
                background: colorVar,
                color: '#ffffff',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {isAgy ? 'Open in agy Terminal' : 'Open in Terminal'}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: '6px 12px',
              borderRadius: 'var(--radius-sm, 6px)',
              border: '1px solid var(--color-border)',
              background: 'none',
              color: 'var(--color-text-primary)',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

