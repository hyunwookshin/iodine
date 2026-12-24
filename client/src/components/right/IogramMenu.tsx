import type { IogramContextTier, IogramGitSource, IogramSummary } from '../../api/files';
import './IogramMenu.css';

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

  const showGitAction = Boolean(gitSource && onGenerateFromGit);

  return (
    <div data-testid="iogram-menu" className="iogram-menu">
      <div className="iogram-menu-header">
        <span className="iogram-menu-note">{note}</span>
        {(offerGenerate || showGitAction) && (
          <div className="iogram-menu-actions">
            {offerGenerate && (
              <button
                type="button"
                onClick={onGenerate}
                disabled={generating}
                className="iogram-menu-action iogram-menu-action-primary"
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
                className="iogram-menu-action iogram-menu-action-accent"
              >
                {gitSource === 'changes' ? 'Generate for changes' : 'Generate for last commit'}
              </button>
            )}
          </div>
        )}
      </div>
      {ordered.map(iogram => {
        const isSuggested = iogram.id === suggestedId;
        return (
          <div
            key={iogram.id}
            data-testid={`iogram-row-${iogram.id}`}
            data-suggested={isSuggested ? 'true' : undefined}
            className={isSuggested ? 'iogram-row iogram-row-suggested' : 'iogram-row'}
          >
            <button
              type="button"
              onClick={() => onSelect(iogram.id)}
              className="iogram-row-select"
            >
              <div className="iogram-row-title-line">
                <span className="iogram-row-title">{iogram.title}</span>
                {isSuggested && (
                  <span className="iogram-row-suggested-badge">
                    Suggested
                  </span>
                )}
              </div>
              <div className="iogram-row-meta">
                {new Date(iogram.updatedAt).toLocaleString()} · {iogram.nodeCount} component{iogram.nodeCount === 1 ? '' : 's'}
              </div>
            </button>
            <button
              type="button"
              onClick={() => { if (window.confirm(`Delete the iogram "${iogram.title}"?`)) onDelete(iogram.id); }}
              title="Delete iogram"
              aria-label={`Delete ${iogram.title}`}
              className="iogram-row-delete"
            >
              ✕
            </button>
          </div>
        );
      })}
    </div>
  );
}
