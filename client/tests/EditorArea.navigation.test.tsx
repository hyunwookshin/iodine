// @vitest-environment happy-dom

import React, { createRef } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenFile } from '../src/types';
import { SETTINGS_TAB_PATH, SettingsProvider, type SettingsStorage } from '../src/settings';

// Stub syntax highlighter (CJS/ESM-incompatible under Vitest) while keeping real MarkdownRenderer.
vi.mock('react-syntax-highlighter', () => ({
  Prism: ({ children, language }: { children: string; language?: string }) => (
    <pre data-testid="syntax-block" data-lang={language}>{children}</pre>
  ),
}));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));

const mockEditorSelection = vi.hoisted(() => ({
  selected: false,
  lines: ['line 1', 'line 2', 'line 3'],
}));

vi.mock('../src/components/editor/MonacoEditor', () => ({
  MonacoEditor: ({ onEditorMount, file }: { onEditorMount?: (ed: unknown) => void; file: OpenFile }) => {
    React.useEffect(() => {
      onEditorMount?.({
        getModel: () => ({
          getLineContent: (n: number) => mockEditorSelection.lines[n - 1] ?? '',
        }),
        getSelection: () => (mockEditorSelection.selected
          ? { isEmpty: () => false, startLineNumber: 2, endLineNumber: 3 }
          : { isEmpty: () => true }),
        getVisibleRanges: () => [{ startLineNumber: 1, endLineNumber: 2 }],
        onDidScrollChange: () => ({ dispose: () => {} }),
        getScrollHeight: () => 200,
        getLayoutInfo: () => ({ height: 100 }),
        getScrollTop: () => 0,
        setScrollTop: () => {},
        revealLineInCenter: () => {},
        deltaDecorations: () => [],
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [file.path]);
    return <div data-testid="monaco" data-path={file.path} />;
  },
}));

vi.mock('../src/components/editor/MergeConflictView', () => ({ default: () => <div data-testid="conflict-view" /> }));
vi.mock('../src/components/editor/CommitDiffView', () => ({ CommitDiffView: () => <div data-testid="commit-diff" /> }));
vi.mock('../src/components/editor/LiveMeetingCard', () => ({ LiveMeetingCard: () => null }));
vi.mock('../src/components/settings/SettingsPage', () => ({ SettingsPage: () => <div data-testid="settings-page" /> }));
vi.mock('../src/hooks/useFileDiff', () => ({ useFileDiff: () => ({ diff: null, refreshDiff: vi.fn() }) }));

let mockSummaryState = {
  summaryContent: '',
  summaryLoading: false,
  summaryError: null as string | null,
  hasCachedSummary: false,
  cachedSummaryObsolete: false,
  summaryObsolete: false,
  handleSwitchToSummary: vi.fn(),
  handleRegenerateSummary: vi.fn(),
};

vi.mock('../src/hooks/useSummary', () => ({
  useSummary: ({ setEditorView }: { setEditorView: (v: 'summary') => void }) => ({
    ...mockSummaryState,
    handleSwitchToSummary: () => {
      mockSummaryState.handleSwitchToSummary();
      setEditorView('summary');
    },
  }),
}));

import { EditorArea, type EditorAreaHandle } from '../src/components/layout/EditorArea';

const makeFile = (path: string, extra: Partial<OpenFile> = {}): OpenFile => ({
  path,
  name: path.split('/').pop() ?? path,
  content: '',
  savedContent: '',
  isDirty: false,
  language: path.endsWith('.md') ? 'markdown' : 'typescript',
  ...extra,
});

function renderArea(openFiles: OpenFile[], activeFilePath: string, overrides: Partial<React.ComponentProps<typeof EditorArea>> = {}) {
  const storage: SettingsStorage = { load: () => ({}), save: () => {} };
  const ref = createRef<EditorAreaHandle>();
  const baseProps: React.ComponentProps<typeof EditorArea> = {
    openFiles,
    activeFilePath,
    onTabClick: vi.fn(),
    onTabClose: vi.fn(),
    onContentChange: vi.fn(),
    workspacePath: '/ws',
    provider: { id: 'google', label: 'Google', models: [], setupTitle: '', setupInstructions: '' },
    model: 'gemini-4-helium',
    onOpenFile: vi.fn(),
    onPreviewRequest: vi.fn(),
    onSummaryRequest: vi.fn(),
    ...overrides,
  };
  const ui = (active: string, extra?: Partial<React.ComponentProps<typeof EditorArea>>) => (
    <SettingsProvider storage={storage}>
      <EditorArea ref={ref} {...baseProps} {...extra} activeFilePath={active} />
    </SettingsProvider>
  );
  const utils = render(ui(activeFilePath));
  return {
    ...utils,
    ref,
    baseProps,
    rerenderActive: (active: string, extra?: Partial<React.ComponentProps<typeof EditorArea>>) =>
      utils.rerender(ui(active, extra)),
  };
}

beforeEach(() => {
  mockEditorSelection.selected = false;
  mockSummaryState = {
    summaryContent: '',
    summaryLoading: false,
    summaryError: null,
    hasCachedSummary: false,
    cachedSummaryObsolete: false,
    summaryObsolete: false,
    handleSwitchToSummary: vi.fn(),
    handleRegenerateSummary: vi.fn(),
  };
  vi.stubGlobal('open', vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('EditorArea navigation, view persistence, and toolbars', () => {
  it('handles markdown wiki links, inline code paths, fenced blocks, and external links', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('cached.ts')) {
        return new Response(JSON.stringify({ content: 'Cached summary text' }), { status: 200 });
      }
      return new Response(JSON.stringify({ content: null }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const mdContent = [
      'See [Guide](../docs/guide.md) and [Cached](cached.ts) and [Docs](https://vitest.dev).',
      '',
      'Inline path: `src/utils/helper.ts`',
      '',
      '```ts',
      'const x = "src/not-a-link.ts";',
      '```',
    ].join('\n');

    const mdFile = makeFile('/ws/src/README.md', { content: mdContent, savedContent: mdContent });
    const cachedFile = makeFile('/ws/src/cached.ts', { content: 'export {}' });
    const { baseProps } = renderArea([mdFile, cachedFile], mdFile.path);

    // Switch .md file to Preview mode
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));

    // External link opens in new tab
    fireEvent.click(screen.getByRole('link', { name: 'Docs' }));
    expect(window.open).toHaveBeenCalledWith('https://vitest.dev', '_blank', 'noopener,noreferrer');

    // Uncached relative .md link opens file and triggers onPreviewRequest
    fireEvent.click(screen.getByRole('link', { name: 'Guide' }));
    await waitFor(() => {
      expect(baseProps.onOpenFile).toHaveBeenCalledWith('/ws/docs/guide.md');
      expect(baseProps.onPreviewRequest).toHaveBeenCalledWith('/ws/docs/guide.md');
    });

    // Cached target already open switches tab and triggers onSummaryRequest
    fireEvent.click(screen.getByRole('link', { name: 'Cached' }));
    await waitFor(() => {
      expect(baseProps.onTabClick).toHaveBeenCalledWith('/ws/src/cached.ts');
      expect(baseProps.onSummaryRequest).toHaveBeenCalledWith('/ws/src/cached.ts');
    });

    // Inline code path is converted to a clickable FilePathLink
    fireEvent.click(screen.getByText('src/utils/helper.ts'));
    await waitFor(() => {
      expect(baseProps.onOpenFile).toHaveBeenCalledWith('/ws/src/src/utils/helper.ts');
    });

    // Fenced code block stays a syntax block, not a FilePathLink
    expect(screen.getByTestId('syntax-block').textContent).toContain('src/not-a-link.ts');
  });

  it('persists per-file editor views across tab switches and restores source for non-previewable files', () => {
    const mdFile = makeFile('/ws/README.md', { content: '# Hello' });
    const tsFile = makeFile('/ws/app.ts', { content: 'const a = 1;' });
    const { rerenderActive } = renderArea([mdFile, tsFile], mdFile.path);

    // Put README.md into Preview
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.queryByTestId('monaco')).toBeNull();

    // Switch to app.ts -> renders Monaco source
    rerenderActive(tsFile.path);
    expect(screen.getByTestId('monaco').dataset.path).toBe('/ws/app.ts');

    // Return to README.md -> remembers Preview
    rerenderActive(mdFile.path);
    expect(screen.queryByTestId('monaco')).toBeNull();
    expect(screen.getByRole('button', { name: 'Source' })).toBeTruthy();
  });

  it('renders correct toolbar buttons and viewers per file type', () => {
    const conflictContent = '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat';
    const conflictFile = makeFile('/ws/conflict.ts', { content: conflictContent });
    const imageFile = makeFile('/ws/logo.png', { isImage: true });
    const pdfFile = makeFile('/ws/doc.pdf', { isPdf: true });
    const urlFile = makeFile('__url__:https://example.com', { name: 'example.com', isUrl: true, url: 'https://example.com' });
    const settingsFile = makeFile(SETTINGS_TAB_PATH, { name: 'Settings', isSettings: true });

    const { rerenderActive } = renderArea([conflictFile, imageFile, pdfFile, urlFile, settingsFile], conflictFile.path);

    // Conflict file shows Conflicts, Generate Summary, and Enable Vim
    expect(screen.getByRole('button', { name: 'Conflicts' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Generate Summary' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Enable Vim' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Conflicts' }));
    expect(screen.getByTestId('conflict-view')).toBeTruthy();

    // Image & PDF & URL & Settings hide source/summary/vim toolbars
    rerenderActive(imageFile.path);
    expect(screen.queryByRole('button', { name: 'Generate Summary' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enable Vim' })).toBeNull();

    rerenderActive(pdfFile.path);
    expect(screen.queryByRole('button', { name: 'Generate Summary' })).toBeNull();

    rerenderActive(urlFile.path);
    expect(screen.getByTitle('example.com').tagName).toBe('IFRAME');

    rerenderActive(settingsFile.path);
    expect(screen.getByTestId('settings-page')).toBeTruthy();
  });

  it('returns visible lines, selected lines, or summary text from getVisibleContext()', () => {
    mockSummaryState.summaryContent = 'Concise module summary';
    const tsFile = makeFile('/ws/app.ts', { content: 'line 1\nline 2\nline 3' });
    const { ref } = renderArea([tsFile], tsFile.path);

    // Visible range fallback when selection is empty
    expect(ref.current?.getVisibleContext()).toBe('File: app.ts (visible lines 1-2)\n1: line 1\n2: line 2');

    // Selected range wins over visible range
    mockEditorSelection.selected = true;
    expect(ref.current?.getVisibleContext()).toBe('File: app.ts (selected lines 2-3)\n2: line 2\n3: line 3');

    // Summary view returns summary text
    fireEvent.click(screen.getByRole('button', { name: 'Generate Summary' }));
    expect(ref.current?.getVisibleContext()).toBe('File: app.ts (generated summary)\nConcise module summary');
  });
});
