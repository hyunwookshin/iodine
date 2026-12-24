// @vitest-environment happy-dom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IogramContextInput, IogramSelection } from '../api/files';
import { useIograms, type IogramOpenFile } from './useIograms';

const api = vi.hoisted(() => ({
  selectIograms: vi.fn(),
  fetchIogram: vi.fn(),
  createIogram: vi.fn(),
  updateIogram: vi.fn(),
  deleteIogram: vi.fn(),
  fetchIogramGitSource: vi.fn(),
  fetchConversations: vi.fn(),
}));

vi.mock('../api/files', () => ({
  selectIograms: api.selectIograms,
  fetchIogram: api.fetchIogram,
  createIogram: api.createIogram,
  updateIogram: api.updateIogram,
  deleteIogram: api.deleteIogram,
  fetchIogramGitSource: api.fetchIogramGitSource,
}));
vi.mock('../api/conversations', () => ({ fetchConversations: api.fetchConversations }));
vi.mock('../utils/contextFiles', () => ({
  extractAgentContextFiles: () => [{ path: '/ws/agent.ts', relPath: 'agent.ts' }],
}));

const summary = (id: string) => ({ id, title: id, createdAt: 1, updatedAt: 1, nodeCount: 1 });
const graphFor = (id: string) => ({ nodes: [{ id, name: id }], edges: [] });

/** The server's answer: open tabs match `match` (if any); otherwise the tier given. */
function serverAnswers({ match, tier = 'open', ids = ['a', 'b'] }: { match: string | null; tier?: IogramSelection['context']['tier']; ids?: string[] }) {
  api.selectIograms.mockImplementation(async (context: IogramContextInput): Promise<IogramSelection> => ({
    iograms: ids.map(summary),
    context: { tier: context.openFiles.length ? 'open' : tier, fileCount: 1 },
    suggestion: match ? { id: match, covers: true } : { id: 'a', covers: false },
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  api.fetchIogram.mockImplementation(async (id: string) => ({ ...summary(id), graph: graphFor(id) }));
  api.fetchConversations.mockResolvedValue([]);
  api.fetchIogramGitSource.mockResolvedValue({ source: null, fileCount: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

const open = (path: string, active = true): IogramOpenFile[] => [{ path, active }];

describe('useIograms', () => {
  it('shows the iogram matching the open files, and the menu when none covers them', async () => {
    serverAnswers({ match: 'b' });
    const { result, rerender } = renderHook(({ files }) => useIograms('/ws', files), { initialProps: { files: open('/ws/b.ts') } });
    await waitFor(() => expect(result.current.graph).toEqual(graphFor('b')));
    expect(result.current.selectedId).toBe('b');
    expect(api.selectIograms).toHaveBeenLastCalledWith({ openFiles: [{ path: '/ws/b.ts', active: true, dirty: undefined }] });

    serverAnswers({ match: null });
    rerender({ files: open('/ws/unrelated.ts') });
    await waitFor(() => expect(result.current.selectedId).toBeNull());
    expect(result.current.graph).toEqual({ nodes: [], edges: [] });
  });

  it('shows the menu with agent-touched files sent as context when no file is open', async () => {
    serverAnswers({ match: 'a', tier: 'agent' });
    const { result } = renderHook(() => useIograms('/ws', []));
    await waitFor(() => expect(result.current.contextTier).toBe('agent'));
    expect(api.selectIograms).toHaveBeenLastCalledWith({ openFiles: [], agentFiles: ['agent.ts'] });
    // Only open tabs auto-select; otherwise the suggestion is shown in the menu.
    expect(result.current.selectedId).toBeNull();
    expect(result.current.suggestion).toEqual({ id: 'a', covers: true });
  });

  it('reports the Git source for the menu, rechecking when the menu opens', async () => {
    serverAnswers({ match: 'b' });
    api.fetchIogramGitSource.mockResolvedValue({ source: 'changes', fileCount: 3 });
    const { result } = renderHook(() => useIograms('/ws', open('/ws/b.ts')));
    await waitFor(() => expect(result.current.gitSource).toBe('changes'));

    api.fetchIogramGitSource.mockResolvedValue({ source: 'lastCommit', fileCount: 2 });
    act(() => { result.current.showMenu(); });
    await waitFor(() => expect(result.current.gitSource).toBe('lastCommit'));
    expect(result.current.selectedId).toBeNull();

    api.fetchIogramGitSource.mockRejectedValue(new Error('offline'));
    act(() => { result.current.showMenu(); });
    await waitFor(() => expect(result.current.gitSource).toBeNull());
  });

  it('refreshes the Git source on demand without disturbing the current selection', async () => {
    serverAnswers({ match: 'b' });
    api.fetchIogramGitSource.mockResolvedValue({ source: 'changes', fileCount: 2 });
    const { result } = renderHook(() => useIograms('/ws', open('/ws/b.ts')));
    await waitFor(() => expect(result.current.selectedId).toBe('b'));
    expect(result.current.gitSource).toBe('changes');

    api.fetchIogramGitSource.mockResolvedValue({ source: 'lastCommit', fileCount: 1 });
    act(() => { result.current.refreshGitSource(); });
    await waitFor(() => expect(result.current.gitSource).toBe('lastCommit'));
    expect(result.current.selectedId).toBe('b');
  });

  it('keeps a manual pick until the open files change', async () => {
    serverAnswers({ match: 'b' });
    const { result, rerender } = renderHook(({ files }) => useIograms('/ws', files), { initialProps: { files: open('/ws/b.ts') } });
    await waitFor(() => expect(result.current.selectedId).toBe('b'));

    await act(async () => { await result.current.select('a'); });
    expect(result.current.selectedId).toBe('a');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(result.current.selectedId).toBe('a');

    rerender({ files: open('/ws/b2.ts') });
    await waitFor(() => expect(result.current.selectedId).toBe('b'));
  });

  it('does not switch while paused (unsaved edits or generating)', async () => {
    serverAnswers({ match: 'a' });
    const { result, rerender } = renderHook(({ files, paused }) => useIograms('/ws', files, paused), {
      initialProps: { files: open('/ws/a.ts'), paused: false },
    });
    await waitFor(() => expect(result.current.selectedId).toBe('a'));

    serverAnswers({ match: 'b' });
    rerender({ files: open('/ws/b.ts'), paused: true });
    await waitFor(() => expect(api.selectIograms).toHaveBeenCalledTimes(2));
    expect(result.current.selectedId).toBe('a');
  });

  it('creates a generated iogram and shows it', async () => {
    serverAnswers({ match: null });
    api.createIogram.mockResolvedValue({ ...summary('new'), graph: graphFor('new') });
    const { result } = renderHook(() => useIograms('/ws', open('/ws/x.ts')));
    await waitFor(() => expect(api.selectIograms).toHaveBeenCalled());

    serverAnswers({ match: null, ids: ['new', 'a', 'b'] });
    await act(async () => { await result.current.create(graphFor('new'), 'New one'); });
    expect(api.createIogram).toHaveBeenCalledWith(graphFor('new'), 'New one');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(result.current.selectedId).toBe('new');
    expect(result.current.graph).toEqual(graphFor('new'));
    expect(result.current.selected?.id).toBe('new');
  });
});
