// @vitest-environment happy-dom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSourceControl } from '../src/hooks/useSourceControl';

const gitApi = vi.hoisted(() => ({
  fetchGitChanges: vi.fn(),
  fetchGitLog: vi.fn(),
  fetchGitBranches: vi.fn(),
  stageFile: vi.fn(),
  unstageFile: vi.fn(),
  stageAll: vi.fn(),
  discardFile: vi.fn(),
  commitChanges: vi.fn(),
  checkoutBranch: vi.fn(),
  stashChanges: vi.fn(),
  pushBranch: vi.fn(),
  pullBranch: vi.fn(),
  fetchTags: vi.fn(),
}));

vi.mock('../src/api/files', () => gitApi);

const flushPromises = () => act(async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
});

beforeEach(() => {
  vi.useFakeTimers();
  gitApi.fetchGitChanges.mockReset().mockResolvedValue({ branch: 'main', staged: [], unstaged: [] });
  gitApi.fetchGitLog.mockReset().mockResolvedValue([]);
  gitApi.fetchGitBranches.mockReset().mockResolvedValue({ local: [], remote: [] });
  gitApi.stageFile.mockReset().mockResolvedValue(undefined);
  gitApi.unstageFile.mockReset().mockResolvedValue(undefined);
  gitApi.stageAll.mockReset().mockResolvedValue(undefined);
  gitApi.discardFile.mockReset().mockResolvedValue(undefined);
  gitApi.commitChanges.mockReset().mockResolvedValue(undefined);
  gitApi.checkoutBranch.mockReset().mockResolvedValue(undefined);
  gitApi.stashChanges.mockReset().mockResolvedValue(undefined);
  gitApi.pushBranch.mockReset().mockResolvedValue(undefined);
  gitApi.pullBranch.mockReset().mockResolvedValue(undefined);
  gitApi.fetchTags.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('alert', vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useSourceControl', () => {
  it('loads git state, polls every 3s, refreshes on window focus, and clears when workspace is null', async () => {
    const { result, rerender, unmount } = renderHook(
      ({ ws }: { ws: string | null }) => useSourceControl(ws),
      { initialProps: { ws: '/project' as string | null } },
    );

    await flushPromises();
    expect(result.current.loaded).toBe(true);
    expect(result.current.branch).toBe('main');
    expect(gitApi.fetchGitChanges).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await flushPromises();
    expect(gitApi.fetchGitChanges).toHaveBeenCalledTimes(2);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flushPromises();
    expect(gitApi.fetchGitChanges).toHaveBeenCalledTimes(3);

    rerender({ ws: null });
    await flushPromises();
    expect(result.current.branch).toBe('');
    expect(result.current.loaded).toBe(false);

    unmount();
    const callsAfterUnmount = gitApi.fetchGitChanges.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(6000);
      window.dispatchEvent(new Event('focus'));
    });
    expect(gitApi.fetchGitChanges).toHaveBeenCalledTimes(callsAfterUnmount);
  });

  it('guards commit when message is blank or nothing is staged, and commits when valid', async () => {
    gitApi.fetchGitChanges.mockResolvedValue({
      branch: 'main',
      staged: [{ path: '/project/a.ts', relPath: 'a.ts', status: 'M' }],
      unstaged: [],
    });

    const { result } = renderHook(() => useSourceControl('/project'));
    await flushPromises();

    // Blank message -> no-op
    act(() => result.current.setCommitMessage('   '));
    await act(async () => { await result.current.commit(); });
    expect(gitApi.commitChanges).not.toHaveBeenCalled();

    // Valid message + staged change -> commits and clears message
    act(() => result.current.setCommitMessage('feat: test'));
    await act(async () => { await result.current.commit(); });
    expect(gitApi.commitChanges).toHaveBeenCalledWith('feat: test');
    expect(result.current.commitMessage).toBe('');

    // Nothing staged -> no-op
    gitApi.fetchGitChanges.mockResolvedValue({ branch: 'main', staged: [], unstaged: [] });
    await act(async () => { await result.current.stageAllChanges(); }); // refreshes staged to []
    act(() => result.current.setCommitMessage('empty'));
    await act(async () => { await result.current.commit(); });
    expect(gitApi.commitChanges).toHaveBeenCalledTimes(1);
  });

  it('handles checkout stash guard confirm, cancel, and stash failure', async () => {
    gitApi.fetchGitChanges.mockResolvedValue({
      branch: 'main',
      staged: [],
      unstaged: [{ path: '/project/dirty.ts', relPath: 'dirty.ts', status: 'M' }],
    });

    const { result } = renderHook(() => useSourceControl('/project'));
    await flushPromises();

    // Cancel stash dialog -> aborts checkout
    let checkoutPromise!: Promise<void>;
    act(() => { checkoutPromise = result.current.checkout('feature'); });
    expect(result.current.confirmDialog.type).toBe('stash');
    act(() => result.current.confirmDialog.onCancel());
    await act(async () => { await checkoutPromise; });
    expect(gitApi.stashChanges).not.toHaveBeenCalled();
    expect(gitApi.checkoutBranch).not.toHaveBeenCalled();

    // Confirm stash dialog -> stashes then checks out
    act(() => { checkoutPromise = result.current.checkout('feature'); });
    await act(async () => { await result.current.confirmDialog.onConfirm(); });
    await act(async () => { await checkoutPromise; });
    expect(gitApi.stashChanges).toHaveBeenCalledTimes(1);
    expect(gitApi.checkoutBranch).toHaveBeenCalledWith('feature');

    // Stash failure -> alerts and aborts checkout
    gitApi.stashChanges.mockRejectedValueOnce(new Error('stash failed'));
    act(() => { checkoutPromise = result.current.checkout('other'); });
    await act(async () => { await result.current.confirmDialog.onConfirm(); });
    await act(async () => { await checkoutPromise; });
    expect(window.alert).toHaveBeenCalledWith('Failed to stash changes:\nstash failed');
    expect(gitApi.checkoutBranch).toHaveBeenCalledTimes(1);
  });

  it('handles detached-HEAD commit checkout confirmation', async () => {
    const { result } = renderHook(() => useSourceControl('/project'));
    await flushPromises();

    let commitCheckout!: Promise<void>;
    act(() => { commitCheckout = result.current.checkoutCommit('abc123456', 'abc1234'); });
    await flushPromises();
    expect(result.current.confirmDialog.type).toBe('detached-commit');

    await act(async () => { await result.current.confirmDialog.onConfirm(); });
    await act(async () => { await commitCheckout; });
    expect(gitApi.checkoutBranch).toHaveBeenCalledWith('abc123456', true);
  });

  it('tracks push and pull success/error status timers', async () => {
    const { result } = renderHook(() => useSourceControl('/project'));
    await flushPromises();

    await act(async () => { await result.current.push(); });
    expect(result.current.pushStatus).toBe('success');
    act(() => { vi.advanceTimersByTime(3000); });
    expect(result.current.pushStatus).toBeNull();

    gitApi.pullBranch.mockRejectedValueOnce(new Error('rebase conflict'));
    await act(async () => { await result.current.pull('pull'); });
    expect(result.current.pullStatus).toBe('error');
    expect(result.current.pullError).toBe('rebase conflict');
    act(() => { vi.advanceTimersByTime(6000); });
    expect(result.current.pullStatus).toBeNull();

    await act(async () => { await result.current.pull('fetchTags'); });
    expect(gitApi.fetchTags).toHaveBeenCalledTimes(1);
    expect(result.current.pullStatus).toBe('success');
  });
});
