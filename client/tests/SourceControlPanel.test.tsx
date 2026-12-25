// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitChange } from '../src/hooks/useSourceControl';

const mockSc = vi.hoisted(() => ({
  pull: vi.fn(),
  push: vi.fn(),
  commit: vi.fn(),
  stage: vi.fn(),
  unstage: vi.fn(),
  stageAllChanges: vi.fn(),
  discard: vi.fn(),
  checkout: vi.fn(),
  checkoutCommit: vi.fn(),
  setCommitMessage: vi.fn(),
}));

let scState: Record<string, unknown>;

vi.mock('../src/hooks/useSourceControl', () => ({
  useSourceControl: () => scState,
}));

import { SourceControlPanel } from '../src/components/sidebar/SourceControlPanel';

const modifiedChange: GitChange = { path: '/project/src/a.ts', relPath: 'src/a.ts', status: 'M' };
const untrackedChange: GitChange = { path: '/project/new.ts', relPath: 'new.ts', status: '??' };

function makeState(overrides: Record<string, unknown> = {}) {
  return {
    branch: 'main',
    loaded: true,
    loading: false,
    staged: [],
    unstaged: [],
    localBranches: [{ name: 'main', isCurrent: true, upstream: 'origin/main' }, { name: 'dev', isCurrent: false }],
    remoteBranches: [{ name: 'origin/feat', shortHash: '111111' }],
    commits: [
      { hash: 'h1', shortHash: 'h1', message: 'HEAD commit', author: 'dev', relativeDate: '1m ago', refs: ['HEAD', 'main'] },
      { hash: 'h2', shortHash: 'h2', message: 'Older commit', author: 'dev', relativeDate: '1h ago', refs: [] },
    ],
    commitMessage: '',
    setCommitMessage: mockSc.setCommitMessage,
    pushStatus: null,
    pushError: '',
    push: mockSc.push,
    pullStatus: null,
    pullError: '',
    pull: mockSc.pull,
    confirmDialog: { type: null, label: '', message: '', onConfirm: vi.fn(), onCancel: vi.fn() },
    commit: mockSc.commit,
    stage: mockSc.stage,
    unstage: mockSc.unstage,
    stageAllChanges: mockSc.stageAllChanges,
    discard: mockSc.discard,
    checkout: mockSc.checkout,
    checkoutCommit: mockSc.checkoutCommit,
    ...overrides,
  };
}

beforeEach(() => {
  Object.values(mockSc).forEach(fn => fn.mockReset());
  scState = makeState();
  vi.stubGlobal('confirm', vi.fn(() => true));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SourceControlPanel', () => {
  it('renders workspace empty states cleanly', () => {
    const { rerender } = render(<SourceControlPanel workspacePath={null} onFileOpen={vi.fn()} />);
    expect(screen.getByText('Open a folder to use source control.')).toBeTruthy();

    scState = makeState({ loaded: false, branch: '' });
    rerender(<SourceControlPanel workspacePath="/project" onFileOpen={vi.fn()} />);
    expect(screen.getByText('Loading…')).toBeTruthy();

    scState = makeState({ loaded: true, branch: '' });
    rerender(<SourceControlPanel workspacePath="/project" onFileOpen={vi.fn()} />);
    expect(screen.getByText('Not a git repository.')).toBeTruthy();
  });

  it('commits via button and Ctrl+Enter only when staged changes and message exist', () => {
    scState = makeState({ staged: [modifiedChange], commitMessage: 'feat: ready' });
    render(<SourceControlPanel workspacePath="/project" onFileOpen={vi.fn()} />);

    const commitBtn = screen.getByRole('button', { name: 'Commit' }) as HTMLButtonElement;
    expect(commitBtn.disabled).toBe(false);
    fireEvent.click(commitBtn);

    const textarea = screen.getByPlaceholderText('Message (Ctrl+Enter to commit)');
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(mockSc.commit).toHaveBeenCalledTimes(2);
  });

  it('supports staging, unstaging, stage-all, discard confirmation, and opening changed files', () => {
    const onFileOpen = vi.fn();
    scState = makeState({ staged: [modifiedChange], unstaged: [untrackedChange] });
    render(<SourceControlPanel workspacePath="/project" onFileOpen={onFileOpen} />);

    fireEvent.click(screen.getByRole('button', { name: 'Stage All' }));
    expect(mockSc.stageAllChanges).toHaveBeenCalledTimes(1);

    // Open a file row
    const stagedRow = screen.getByTitle('src/a.ts');
    fireEvent.click(stagedRow);
    expect(onFileOpen).toHaveBeenCalledWith('/project/src/a.ts');

    // Hover to reveal action buttons and unstage / discard
    fireEvent.mouseEnter(stagedRow);
    fireEvent.click(screen.getByTitle('Unstage Changes'));
    expect(mockSc.unstage).toHaveBeenCalledWith('src/a.ts');
    fireEvent.mouseLeave(stagedRow);

    const untrackedRow = screen.getByTitle('new.ts');
    fireEvent.mouseEnter(untrackedRow);
    fireEvent.click(screen.getByTitle('Discard Changes'));
    expect(window.confirm).toHaveBeenCalledWith("Delete 'new.ts'? This cannot be undone.");
    expect(mockSc.discard).toHaveBeenCalledWith('new.ts', true);
  });

  it('handles branch checkout, commit inspection/detached checkout, and confirm dialog overlay', () => {
    const onCommitSelect = vi.fn();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    scState = makeState({
      confirmDialog: {
        type: 'stash',
        label: 'dev',
        message: 'Stash changes before switching?',
        onConfirm,
        onCancel,
      },
    });

    render(<SourceControlPanel workspacePath="/project" onFileOpen={vi.fn()} onCommitSelect={onCommitSelect} />);

    // Confirm dialog overlay buttons
    fireEvent.click(screen.getByRole('button', { name: 'Stash & Switch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Switch local branch
    fireEvent.click(screen.getByTitle("Switch to 'dev'"));
    expect(mockSc.checkout).toHaveBeenCalledWith('dev');

    // Inspect older commit and trigger detached-HEAD checkout on hover
    const olderRow = screen.getByTitle('Inspect commit h2');
    fireEvent.click(olderRow);
    expect(onCommitSelect).toHaveBeenCalledWith('h2');

    fireEvent.mouseEnter(olderRow);
    fireEvent.click(screen.getByTitle('Checkout commit h2 (detached HEAD)'));
    expect(mockSc.checkoutCommit).toHaveBeenCalledWith('h2', 'h2');
  });

  it('handles pull menu gating on dirty workspace and push/pull errors', () => {
    scState = makeState({ unstaged: [modifiedChange], pullStatus: 'error', pullError: 'boom', pushStatus: 'error', pushError: 'denied' });
    render(<SourceControlPanel workspacePath="/project" onFileOpen={vi.fn()} />);

    expect(screen.getByTitle('Push failed: denied')).toBeTruthy();
    fireEvent.click(screen.getByTitle('Failed: boom'));
    const pullBtn = screen.getByText('Pull (rebase)').closest('button') as HTMLButtonElement;
    const tagsBtn = screen.getByText('Fetch tags').closest('button') as HTMLButtonElement;
    expect(pullBtn.disabled).toBe(true);
    expect(tagsBtn.disabled).toBe(false);

    fireEvent.click(tagsBtn);
    expect(mockSc.pull).toHaveBeenCalledWith('fetchTags');
  });
});
