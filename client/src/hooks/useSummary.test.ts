// @vitest-environment happy-dom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpenFile } from '../types';
import { DEFAULT_PROVIDER } from '../providers';
import { useSummary } from './useSummary';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const makeFile = (path: string, extra: Partial<OpenFile> = {}): OpenFile => ({
  path,
  name: path.split('/').pop() ?? path,
  content: 'const x = 1;',
  savedContent: 'const x = 1;',
  isDirty: false,
  language: 'typescript',
  ...extra,
});

function sseResponse(chunks: string[]) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('useSummary', () => {
  it('probes cache for text, directory, and external files while skipping images and PDFs', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('src%2Fapp.ts')) {
        return new Response(JSON.stringify({ content: 'Cached', obsolete: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ content: null }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const setEditorView = vi.fn();
    const { result, rerender } = renderHook(
      ({ activeFile }: { activeFile: OpenFile | null }) =>
        useSummary({
          activeFile,
          workspacePath: '/ws',
          provider: DEFAULT_PROVIDER,
          model: 'gemini-4-helium',
          editorView: 'source',
          setEditorView,
        }),
      { initialProps: { activeFile: makeFile('/ws/src/app.ts') as OpenFile | null } },
    );

    await waitFor(() => expect(result.current.hasCachedSummary).toBe(true));
    expect(result.current.cachedSummaryObsolete).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/ai-summary?path=src%2Fapp.ts');

    // Directory tab probes directory summary endpoint and resets prior state
    rerender({ activeFile: makeFile('/ws/src', { isDirectory: true, content: '', savedContent: '' }) });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(String(fetchMock.mock.calls[1][0])).toContain('/api/ai-directory-summary?path=src');
    expect(result.current.hasCachedSummary).toBe(false);
    expect(result.current.cachedSummaryObsolete).toBe(false);

    // External file includes parent workspacePath query parameter
    rerender({ activeFile: makeFile('/tmp/ext/notes.md', { isExternal: true }) });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const extUrl = String(fetchMock.mock.calls[2][0]);
    expect(extUrl).toContain('/api/ai-summary?path=notes.md');
    expect(extUrl).toContain('workspacePath=%2Ftmp%2Fext');

    // Images and PDFs do not trigger cache probes
    rerender({ activeFile: makeFile('/ws/logo.png', { isImage: true }) });
    rerender({ activeFile: makeFile('/ws/doc.pdf', { isPdf: true }) });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('uses cached summary on handleSwitchToSummary without generating and avoids duplicate loads', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ content: 'Stale summary', obsolete: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const setEditorView = vi.fn();
    const onSummaryOpen = vi.fn();
    const onSummaryContentChange = vi.fn();

    const { result } = renderHook(() =>
      useSummary({
        activeFile: makeFile('/ws/index.ts'),
        workspacePath: '/ws',
        provider: DEFAULT_PROVIDER,
        model: 'gemini-4-helium',
        editorView: 'source',
        setEditorView,
        onSummaryOpen,
        onSummaryContentChange,
      }),
    );

    await waitFor(() => expect(result.current.hasCachedSummary).toBe(true));

    await act(async () => {
      await result.current.handleSwitchToSummary();
    });

    expect(setEditorView).toHaveBeenCalledWith('summary');
    expect(onSummaryOpen).toHaveBeenCalledTimes(1);
    expect(result.current.summaryContent).toBe('Stale summary');
    expect(result.current.summaryObsolete).toBe(true);
    expect(result.current.summaryLoading).toBe(false);
    expect(onSummaryContentChange).toHaveBeenLastCalledWith('Stale summary');

    // Second call with existing summaryContent short-circuits without hitting fetch again
    const callsBefore = fetchMock.mock.calls.length;
    await act(async () => {
      await result.current.handleSwitchToSummary();
    });
    expect(fetchMock).toHaveBeenCalledTimes(callsBefore);
  });

  it('streams SSE summary generation, clears obsolete flags on done, and regenerates skipping cache', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/generate')) {
        return sseResponse([
          'event: text_delta\ndata: {"text":"Part 1 "}\n\n',
          'event: text_delta\ndata: {"text":"Part 2"}\n\nevent: done\ndata: {}\n\n',
        ]);
      }
      return new Response(JSON.stringify({ content: null }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const setEditorView = vi.fn();
    const { result } = renderHook(() =>
      useSummary({
        activeFile: makeFile('/ws/src/main.ts'),
        workspacePath: '/ws',
        provider: DEFAULT_PROVIDER,
        model: 'gemini-4-helium',
        editorView: 'source',
        setEditorView,
      }),
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.handleSwitchToSummary();
    });

    expect(result.current.summaryContent).toBe('Part 1 Part 2');
    expect(result.current.summaryLoading).toBe(false);
    expect(result.current.hasCachedSummary).toBe(true);
    expect(result.current.summaryObsolete).toBe(false);
    expect(result.current.cachedSummaryObsolete).toBe(false);

    const genCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/generate'));
    expect(JSON.parse(String((genCall?.[1] as RequestInit).body))).toEqual({
      filePath: 'src/main.ts',
      provider: DEFAULT_PROVIDER.id,
      model: 'gemini-4-helium',
    });

    // Regenerate bypasses GET cache and streams fresh content
    const callsBeforeRegen = fetchMock.mock.calls.length;
    await act(async () => {
      result.current.handleRegenerateSummary();
    });
    await waitFor(() => expect(result.current.summaryLoading).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeRegen + 1);
    expect(String(fetchMock.mock.calls[callsBeforeRegen][0])).toContain('/api/ai-summary/generate');
    expect(result.current.summaryContent).toBe('Part 1 Part 2');
  });

  it('handles HTTP and SSE error events and honors summaryRequestPath auto-generation', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ai-directory-summary/generate')) {
        return new Response(null, { status: 500 });
      }
      if (url.includes('/api/ai-summary/generate')) {
        return sseResponse(['event: error\ndata: {"message":"Model quota exceeded"}\n\n']);
      }
      return new Response(JSON.stringify({ content: null }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onSummaryHandled = vi.fn();
    let currentView: 'source' | 'preview' | 'summary' | 'conflicts' = 'source';
    const setEditorView = vi.fn((v: typeof currentView) => {
      currentView = v;
    });

    const { result, rerender } = renderHook<
      ReturnType<typeof useSummary>,
      { summaryRequestPath: string | null; editorView: 'source' | 'preview' | 'summary' | 'conflicts' }
    >(
      ({ summaryRequestPath, editorView }) =>
        useSummary({
          activeFile: makeFile('/ws/dir', { isDirectory: true }),
          workspacePath: '/ws',
          provider: DEFAULT_PROVIDER,
          model: 'gemini-4-helium',
          editorView,
          setEditorView,
          summaryRequestPath,
          onSummaryHandled,
        }),
      { initialProps: { summaryRequestPath: '/ws/dir' as string | null, editorView: 'source' as typeof currentView } },
    );

    expect(setEditorView).toHaveBeenCalledWith('summary');
    expect(onSummaryHandled).toHaveBeenCalledTimes(1);

    // Rerender with editorView='summary' triggers automatic directory generation -> HTTP 500 error
    rerender({ summaryRequestPath: null, editorView: 'summary' });
    await waitFor(() => expect(result.current.summaryError).toBe('Failed to start generation'));
    expect(result.current.summaryLoading).toBe(false);

    // SSE error event sets server-provided error message
    const { result: sseResult } = renderHook(() =>
      useSummary({
        activeFile: makeFile('/ws/file.ts'),
        workspacePath: '/ws',
        provider: DEFAULT_PROVIDER,
        model: 'gemini-4-helium',
        editorView: 'source',
        setEditorView: vi.fn(),
      }),
    );

    await act(async () => {
      await sseResult.current.handleSwitchToSummary(true);
    });
    expect(sseResult.current.summaryError).toBe('Model quota exceeded');
    expect(sseResult.current.summaryLoading).toBe(false);
  });
});
