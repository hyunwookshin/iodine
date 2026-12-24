import { useState } from 'react';
import { revertAgentEdit } from '../../api/agent';

interface RevertButtonProps {
  toolCallId: string;
  onReverted: (path: string) => void;
}

type State = 'idle' | 'reverting' | 'stale' | 'reverted';

const buttonStyle: React.CSSProperties = {
  background: 'transparent',
  border: '1px solid var(--color-border)',
  borderRadius: 'var(--radius-pill)',
  color: 'var(--color-text-primary)',
  cursor: 'pointer',
  fontSize: 10,
  padding: '3px 10px',
};

const dangerStyle: React.CSSProperties = {
  ...buttonStyle,
  background: 'var(--tone-error-bg)',
  border: '1px solid transparent',
  color: 'var(--tone-error-fg)',
  fontWeight: 600,
};

export function RevertButton({ toolCallId, onReverted }: RevertButtonProps) {
  const [state, setState] = useState<State>('idle');
  const [error, setError] = useState<string | null>(null);
  const [stalePath, setStalePath] = useState<string | null>(null);

  const run = async (force: boolean) => {
    setState('reverting');
    setError(null);
    try {
      const result = await revertAgentEdit(toolCallId, force);
      if (result.outcome === 'stale') {
        setStalePath(result.path);
        setState('stale');
        return;
      }
      setState('reverted');
      onReverted(result.path);
    } catch (err) {
      setState('idle');
      setError(err instanceof Error ? err.message : 'Revert failed');
    }
  };

  if (state === 'reverted') return <span style={{ fontSize: 10, color: 'var(--color-text-secondary)' }}>Reverted</span>;

  if (state === 'stale') {
    const name = stalePath?.split('/').pop() ?? 'This file';
    return (
      <div style={{ background: 'var(--color-bg-callout)', border: '1px solid var(--color-border-callout)', borderRadius: 5, padding: '7px 9px' }}>
        <div style={{ fontSize: 10, color: 'var(--color-text-callout)', marginBottom: 6 }}>
          {name} changed after this edit. Reverting discards those changes.
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" onClick={() => run(true)} style={dangerStyle}>Revert anyway</button>
          <button type="button" onClick={() => setState('idle')} style={buttonStyle}>Cancel</button>
        </div>
      </div>
    );
  }

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <button type="button" disabled={state === 'reverting'} onClick={() => run(false)} style={state === 'reverting' ? { ...buttonStyle, opacity: 0.6, cursor: 'default' } : buttonStyle}>
        {state === 'reverting' ? 'Reverting…' : 'Revert'}
      </button>
      {error && <span style={{ fontSize: 10, color: 'var(--color-error)' }}>{error}</span>}
    </span>
  );
}
