import type { IogramContextTier, IogramGitSource, IogramSummary } from '../../api/files';

/**
 * The list of saved iograms, shown when no file is open or no iogram covers the open files.
 * The server's best match for the current context is marked as suggested and listed first.
 */

const TIER_SOURCE: Record<Exclude<IogramContextTier, null>, string> = {
  open: 'the files you have open',
  agent: 'files agents recently touched',
  commits: 'your last 5 commits',
};

export function IogramMenu({
  iograms,
  suggestion,
  contextTier,
  generating,
  onSelect,
  onDelete,
  onGenerate,
  gitSource = null,
  onGenerateFromGit,
}: {
  iograms: readonly IogramSummary[];
  suggestion: { id: string; covers: boolean } | null;
  contextTier: IogramContextTier;
  generating: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  onGenerate: () => void;
  /** Shows a Git button when set: generate from uncommitted changes, or the last commit when clean. */
  gitSource?: IogramGitSource | null;
  onGenerateFromGit?: (source: IogramGitSource) => void;
}) {
  const suggestedId = suggestion?.covers ? suggestion.id : null;
  const ordered = suggestedId
    ? [...iograms.filter(i => i.id === suggestedId), ...iograms.filter(i => i.id !== suggestedId)]
    : iograms;

  let note: string;
  let offerGenerate = false;
  if (contextTier === 'open') {
    note = iograms.length ? 'None of your iograms covers the files you have open.' : 'No iograms yet.';
    offerGenerate = true;
  } else if (!iograms.length) {
    note = contextTier
      ? `No iograms yet. Generate builds one from ${TIER_SOURCE[contextTier]}.`
      : 'No iograms yet. Open a file and Generate to build one.';
    offerGenerate = contextTier !== null;
  } else {
    note = suggestedId && contextTier
      ? `No file is open. Suggested from ${TIER_SOURCE[contextTier]}.`
      : 'No file is open. Pick an iogram.';
  }

  return (
    <div data-testid="iogram-menu" style={{ flex: 1, overflow: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--color-text-secondary)' }}>
        <span style={{ flex: 1 }}>{note}</span>
        {offerGenerate && (
          <button
            type="button"
            onClick={onGenerate}
            disabled={generating}
            style={{
              border: 'none',
              background: generating ? 'var(--tone-neutral-bg)' : 'var(--tone-primary-bg)',
              borderRadius: 'var(--radius-pill)',
              color: generating ? 'var(--tone-neutral-fg)' : 'var(--tone-primary-fg)',
              fontSize: 11,
              fontWeight: 600,
              padding: '4px 12px',
              cursor: generating ? 'default' : 'pointer',
              opacity: generating ? 0.55 : 1,
              flexShrink: 0,
            }}
          >
            {generating ? '… Analyzing' : contextTier === 'open' ? 'Generate for open files' : 'Generate'}
          </button>
        )}
        {gitSource && onGenerateFromGit && (
          <button
            type="button"
            onClick={() => onGenerateFromGit(gitSource)}
            disabled={generating}
            title={gitSource === 'changes'
              ? 'Generate a new iogram from staged, unstaged and new files'
              : 'Generate a new iogram from the files in the last commit'}
            style={{
              border: 'none',
              background: generating ? 'var(--tone-neutral-bg)' : 'var(--tone-accent-bg)',
              borderRadius: 'var(--radius-pill)',
              color: generating ? 'var(--tone-neutral-fg)' : 'var(--tone-accent-fg)',
              fontSize: 11,
              fontWeight: 600,
              padding: '4px 12px',
              cursor: generating ? 'default' : 'pointer',
              opacity: generating ? 0.55 : 1,
              flexShrink: 0,
            }}
          >
            {gitSource === 'changes' ? 'Generate for changes' : 'Generate for last commit'}
          </button>
        )}
      </div>
      {ordered.map(iogram => (
        <div
          key={iogram.id}
          data-testid={`iogram-row-${iogram.id}`}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            background: 'var(--color-bg-subtle)',
            border: '1px solid var(--color-border)',
            borderRadius: 'var(--radius-sm)',
            padding: '6px 6px 6px 10px',
          }}
        >
          <button
            type="button"
            onClick={() => onSelect(iogram.id)}
            style={{ flex: 1, minWidth: 0, background: 'none', border: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', color: 'var(--color-text-primary)' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{iogram.title}</span>
              {iogram.id === suggestedId && (
                <span style={{
                  fontSize: 9,
                  fontWeight: 600,
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  background: 'var(--tone-warning-bg)',
                  color: 'var(--tone-warning-fg)',
                  borderRadius: 'var(--radius-pill)',
                  padding: '1px 7px',
                  flexShrink: 0,
                }}>
                  Suggested
                </span>
              )}
            </div>
            <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
              {new Date(iogram.updatedAt).toLocaleString()} · {iogram.nodeCount} component{iogram.nodeCount === 1 ? '' : 's'}
            </div>
          </button>
          <button
            type="button"
            onClick={() => { if (window.confirm(`Delete the iogram "${iogram.title}"?`)) onDelete(iogram.id); }}
            title="Delete iogram"
            aria-label={`Delete ${iogram.title}`}
            style={{
              background: 'none',
              border: 'none',
              borderRadius: 'var(--radius-xs)',
              color: 'var(--color-text-secondary)',
              cursor: 'pointer',
              fontSize: 12,
              padding: '2px 5px',
              flexShrink: 0,
            }}
            onMouseEnter={e => { e.currentTarget.style.background = 'var(--tone-error-bg)'; e.currentTarget.style.color = 'var(--tone-error-fg)'; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = 'var(--color-text-secondary)'; }}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
