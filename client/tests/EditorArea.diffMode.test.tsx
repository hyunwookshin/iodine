// @vitest-environment happy-dom
import React, { createRef } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenFile } from '../src/types';
import type { WorkingDiff } from '../src/api/files';
import { SettingsProvider, type SettingsStorage } from '../src/settings';

// Diff Mode (Settings → Editor → View mode): files with uncommitted changes show in one
// scrollable Changes view of hunks against HEAD; clicking a line edits it in File Mode.

const mocks = vi.hoisted(() => ({
  fetchWorkingDiff: vi.fn(),
  revealed: [] as number[],
}));

vi.mock('react-syntax-highlighter', () => ({ Prism: ({ children }: { children: string }) => <pre>{children}</pre> }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('../src/components/editor/MonacoEditor', () => ({
  MonacoEditor: ({ file, onEditorMount }: { file: OpenFile; onEditorMount?: (editor: unknown) => void }) => {
    React.useEffect(() => {
      onEditorMount?.({
        getModel: () => ({ getLineContent: () => '', getLineMaxColumn: () => 1, getLineCount: () => 100 }),
        getSelection: () => ({ isEmpty: () => true }),
        getVisibleRanges: () => [{ startLineNumber: 1, endLineNumber: 2 }],
        onDidScrollChange: () => ({ dispose: () => {} }),
        getScrollHeight: () => 200,
        getLayoutInfo: () => ({ height: 100 }),
        getScrollTop: () => 0,
        setScrollTop: () => {},
        revealLineInCenter: (line: number) => { mocks.revealed.push(line); },
        setSelection: () => {},
        deltaDecorations: () => [],
      });
    }, [file.path]); // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid="monaco" data-path={file.path} />;
  },
}));
vi.mock('../src/components/editor/MergeConflictView', () => ({ default: () => null }));
vi.mock('../src/components/editor/CommitDiffView', () => ({ CommitDiffView: () => null }));
vi.mock('../src/components/editor/LiveMeetingCard', () => ({ LiveMeetingCard: () => null }));
vi.mock('../src/components/settings/SettingsPage', () => ({ SettingsPage: () => null }));
vi.mock('../src/hooks/useFileDiff', () => ({ useFileDiff: () => ({ diff: null, refreshDiff: vi.fn() }) }));
vi.mock('../src/api/files', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/api/files')>()),
  fetchWorkingDiff: mocks.fetchWorkingDiff,
}));

import { EditorArea, type EditorAreaHandle } from '../src/components/layout/EditorArea';

const DIFF: WorkingDiff = {
  repo: true,
  files: [
    { path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, hunks: [{ header: '@@ -9,3 +9,3 @@', oldStart: 9, newStart: 9, lines: [
      { type: 'context', text: 'before', oldLine: 9, newLine: 9 },
      { type: 'del', text: 'old line', oldLine: 10 },
      { type: 'add', text: 'new line', newLine: 10 },
      { type: 'context', text: 'after', oldLine: 11, newLine: 11 },
    ] }] },
    { path: 'src/b.ts', status: 'added', additions: 1, deletions: 0, hunks: [{ header: '@@ -0,0 +1,1 @@', oldStart: 0, newStart: 1, lines: [
      { type: 'add', text: 'brand new', newLine: 1 },
    ] }] },
  ],
};

const file = (path: string, extra: Partial<OpenFile> = {}): OpenFile => ({
  path, name: path.split('/').pop() ?? path, content: 'x', savedContent: 'x', isDirty: false, language: 'typescript', ...extra,
});

function renderArea(
  active: string,
  viewMode: 'file' | 'diff',
  overrides: {
    onOpenFile?: ReturnType<typeof vi.fn>;
    onTabClick?: ReturnType<typeof vi.fn>;
    onOpenSettings?: ReturnType<typeof vi.fn>;
    onDiffNavigate?: ReturnType<typeof vi.fn>;
    onGoBack?: ReturnType<typeof vi.fn>;
    onGoForward?: ReturnType<typeof vi.fn>;
    canGoBack?: boolean;
    canGoForward?: boolean;
    openFiles?: OpenFile[];
  } = {},
) {
  const storage: SettingsStorage = { load: () => ({ 'editor.viewMode': viewMode }), save: () => {} };
  const ref = createRef<EditorAreaHandle>();
  const onOpenFile = overrides.onOpenFile ?? vi.fn();
  const onTabClick = overrides.onTabClick ?? vi.fn();
  const onOpenSettings = overrides.onOpenSettings ?? vi.fn();
  const onDiffNavigate = overrides.onDiffNavigate ?? vi.fn();
  const onGoBack = overrides.onGoBack ?? vi.fn();
  const onGoForward = overrides.onGoForward ?? vi.fn();
  const openFiles = overrides.openFiles ?? [file('/ws/src/a.ts'), file('/ws/src/b.ts'), file('/ws/src/clean.ts')];
  const ui = (activePath: string) => (
    <SettingsProvider storage={storage}>
      <EditorArea ref={ref} openFiles={openFiles} activeFilePath={activePath} onTabClick={onTabClick} onTabClose={vi.fn()}
        onContentChange={vi.fn()} workspacePath="/ws" model="gemini-4-helium" onOpenFile={onOpenFile}
        onOpenSettings={onOpenSettings}
        onDiffNavigate={onDiffNavigate}
        canGoBack={overrides.canGoBack} canGoForward={overrides.canGoForward}
        onGoBack={onGoBack} onGoForward={onGoForward}
        provider={{ id: 'google', label: 'Google', models: [], setupTitle: '', setupInstructions: '' } as never}
        onPreviewRequest={vi.fn()} onSummaryRequest={vi.fn()} />
    </SettingsProvider>
  );
  const rendered = render(ui(active));
  return { ref, onOpenFile, onTabClick, onOpenSettings, onDiffNavigate, onGoBack, onGoForward, rerenderActive: (next: string) => rendered.rerender(ui(next)) };
}

beforeEach(() => {
  mocks.fetchWorkingDiff.mockReset().mockResolvedValue(DIFF);
  mocks.revealed = [];
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(cleanup);

describe('EditorArea Diff Mode', () => {
  it('keeps File Mode as is, without asking git for changes', () => {
    renderArea('/ws/src/a.ts', 'file');
    expect(screen.getByTestId('monaco')).toBeTruthy();
    expect(screen.queryByTestId('changes-view')).toBeNull();
    expect(mocks.fetchWorkingDiff).not.toHaveBeenCalled();
  });

  it('shows every changed file as hunks in one view when the active file has changes', async () => {
    renderArea('/ws/src/a.ts', 'diff');
    const view = await screen.findByTestId('changes-view');
    expect(screen.queryByTestId('monaco')).toBeNull();
    expect(within(view).getByText('src/a.ts')).toBeTruthy();
    expect(within(view).getByText('src/b.ts')).toBeTruthy();
    expect(within(view).getByText('new line')).toBeTruthy();
    expect(screen.getByTestId('diff-status').textContent).toBe('Diff Mode · 2 files changed since HEAD');
    expect(screen.queryByText(/Vim/)).toBeNull();
  });

  it('opens a clicked line for editing in File Mode, with a way back', async () => {
    renderArea('/ws/src/a.ts', 'diff');
    fireEvent.click(within(await screen.findByTestId('changes-view')).getByText('new line'));
    expect(await screen.findByTestId('monaco')).toBeTruthy();
    await waitFor(() => expect(mocks.revealed).toContain(10));
    expect(screen.getByTestId('diff-status').textContent).toBe('Diff Mode · editing');

    fireEvent.click(screen.getByRole('button', { name: 'Back to changes' }));
    expect(await screen.findByTestId('changes-view')).toBeTruthy();
  });

  it('asks the workbench to open another file clicked in the view', async () => {
    const { onOpenFile } = renderArea('/ws/src/a.ts', 'diff');
    fireEvent.click(within(await screen.findByTestId('changes-view')).getByText('brand new'));
    expect(onOpenFile).toHaveBeenCalledWith('/ws/src/b.ts');
  });

  it('shows a notice for unchanged files until Continue is clicked, and links to Settings for File Mode', async () => {
    const { onOpenSettings } = renderArea('/ws/src/clean.ts', 'diff');
    await waitFor(() => expect(screen.getByTestId('diff-status').textContent).toBe('Diff Mode · no changes in this file'));

    // File contents stay hidden behind the helpful notice until the user clicks Continue
    const notice = screen.getByTestId('unchanged-file-notice');
    expect(notice.textContent).toContain('No changes made to this file');
    expect(screen.queryByTestId('monaco')).toBeNull();

    // Switch to File Mode navigates to Settings → Editor; no "View all changes" link in the notice card
    expect(within(notice).queryByRole('button', { name: /View all changes/ })).toBeNull();
    fireEvent.click(within(notice).getByRole('button', { name: 'Switch to File Mode' }));
    expect(onOpenSettings).toHaveBeenCalledWith('editor');

    // Continue reveals Monaco, where the bottom toolbar still offers View all changes -> Show file
    fireEvent.click(within(notice).getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('monaco')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View all changes (2)' }));
    expect(await screen.findByTestId('changes-view')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show file' }));
    expect(await screen.findByTestId('monaco')).toBeTruthy();
  });

  it('reveals an unchanged file in Monaco only after clicking Continue', async () => {
    renderArea('/ws/src/clean.ts', 'diff');
    const notice = await screen.findByTestId('unchanged-file-notice');
    expect(screen.queryByTestId('monaco')).toBeNull();

    fireEvent.click(within(notice).getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('monaco')).toBeTruthy();
    expect(screen.queryByTestId('unchanged-file-notice')).toBeNull();
  });

  it('overloads ← and → arrows in Diff Mode to iterate over modified files (and keeps history nav in File Mode)', async () => {
    // File Mode preserves normal history back/forward
    const fileMode = renderArea('/ws/src/a.ts', 'file', { canGoBack: true, canGoForward: true });
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go forward' }));
    expect(fileMode.onGoBack).toHaveBeenCalledTimes(1);
    expect(fileMode.onGoForward).toHaveBeenCalledTimes(1);
    cleanup();

    // Diff Mode iterates across modified files (including opening unopened ones and focusing deleted ones)
    mocks.fetchWorkingDiff.mockResolvedValue({
      repo: true,
      files: [
        ...DIFF.files,
        { path: 'src/removed.ts', status: 'deleted', additions: 0, deletions: 1, hunks: [{ header: '@@ -1 +0,0 @@', oldStart: 1, newStart: 0, lines: [{ type: 'del', text: 'gone', oldLine: 1 }] }] },
      ],
    });
    const diffMode = renderArea('/ws/src/a.ts', 'diff', {
      openFiles: [file('/ws/src/a.ts'), file('/ws/src/clean.ts')],
    });
    await screen.findByTestId('changes-view');
    expect(screen.getByTestId('diff-nav-position').textContent).toBe('1/3');

    // → from src/a.ts opens unopened src/b.ts (2/3) and switches left sidebar to Source Control
    fireEvent.click(screen.getByRole('button', { name: /Next modified file \(src\/b\.ts\)/ }));
    expect(diffMode.onOpenFile).toHaveBeenCalledWith('/ws/src/b.ts');
    expect(diffMode.onDiffNavigate).toHaveBeenCalledWith('/ws/src/b.ts');
    expect(diffMode.onGoForward).not.toHaveBeenCalled();
    expect(screen.getByTestId('diff-nav-position').textContent).toBe('2/3');

    // → from src/b.ts focuses deleted src/removed.ts (3/3) inside ChangesView without calling onOpenFile
    diffMode.onOpenFile.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Next modified file \(src\/removed\.ts\)/ }));
    expect(diffMode.onOpenFile).not.toHaveBeenCalled();
    expect(diffMode.onDiffNavigate).toHaveBeenCalledWith('/ws/src/removed.ts');
    expect(screen.getByTestId('diff-nav-position').textContent).toBe('3/3');

    // ← from src/removed.ts steps back to src/b.ts (2/3)
    fireEvent.click(screen.getByRole('button', { name: /Previous modified file \(src\/b\.ts\)/ }));
    expect(diffMode.onOpenFile).toHaveBeenCalledWith('/ws/src/b.ts');
    expect(screen.getByTestId('diff-nav-position').textContent).toBe('2/3');

    // From an unchanged file, → jumps to the first modified file (src/a.ts, already open -> onTabClick)
    diffMode.rerenderActive('/ws/src/clean.ts');
    await screen.findByTestId('unchanged-file-notice');
    fireEvent.click(screen.getByRole('button', { name: /Next modified file \(src\/a\.ts\)/ }));
    expect(diffMode.onTabClick).toHaveBeenCalledWith('/ws/src/a.ts');
  });

  it('sends open_file for a changed file to its hunk in the view, and the diff as visual context', async () => {
    const { ref } = renderArea('/ws/src/a.ts', 'diff');
    await screen.findByTestId('changes-view');
    (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mockClear();
    ref.current!.navigateToLine('/ws/src/a.ts', 11);
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
    const target = (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mock.contexts.at(-1) as HTMLElement;
    expect(target.dataset.newLine).toBe('11');
    expect(mocks.revealed).toEqual([]);
    expect(ref.current!.getVisibleContext()).toContain('Uncommitted changes to src/a.ts');
  });

  it('falls back to File Mode outside a git repository', async () => {
    mocks.fetchWorkingDiff.mockResolvedValue({ repo: false, files: [] });
    renderArea('/ws/src/a.ts', 'diff');
    await waitFor(() => expect(screen.getByTestId('diff-status').textContent).toBe('Diff Mode · not a git repository'));
    expect(screen.getByTestId('monaco')).toBeTruthy();
  });

  it('shows diff-mode copy on the welcome screen when no file is open', () => {
    renderArea('', 'diff', { openFiles: [] });
    expect(screen.getByText('Start conversations with agents to see the diffs.')).toBeTruthy();
    cleanup();

    renderArea('', 'file', { openFiles: [] });
    expect(screen.getByText('Open a folder and select a file to start editing.')).toBeTruthy();
  });
});
