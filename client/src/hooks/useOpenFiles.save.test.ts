// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFileContent, putFileContent } from '../api/files';
import { useOpenFiles } from './useOpenFiles';

vi.mock('../api/files', () => ({
  fetchFileContent: vi.fn(),
  putFileContent: vi.fn(),
}));

const path = '/workspace/notes.txt';
const original = 'original text';
const readFile = vi.mocked(fetchFileContent);
const writeFile = vi.mocked(putFileContent);

function delayNextWrite() {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  writeFile.mockReturnValueOnce(pending);
  return finish;
}

async function openNotes() {
  const hook = renderHook(useOpenFiles);
  await act(async () => hook.result.current.openFile({ path, name: 'notes.txt', type: 'file', children: null }));
  return hook.result;
}

beforeEach(() => {
  readFile.mockReset().mockResolvedValue(original);
  writeFile.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

describe('useOpenFiles.saveFile', () => {
  it('keeps edits made during a save unsaved and keeps the tab open', async () => {
    const result = await openNotes();
    const finishSave = delayNextWrite();

    act(() => result.current.updateContent(path, 'first edit'));
    await act(async () => { void result.current.saveFile(path); });
    expect(writeFile.mock.calls).toEqual([[path, 'first edit']]);

    act(() => result.current.updateContent(path, 'second edit'));
    await act(async () => finishSave());
    expect(result.current.activeFile).toMatchObject({
      content: 'second edit', savedContent: 'first edit', isDirty: true,
    });

    act(() => result.current.closeUneditedFiles());
    expect(result.current.openFiles).toHaveLength(1);
  });

  it.each(['second edit', original])('saves %s after the previous write finishes', async latest => {
    const result = await openNotes();
    const finishFirst = delayNextWrite();
    const finishSecond = delayNextWrite();

    act(() => result.current.updateContent(path, 'first edit'));
    await act(async () => { void result.current.saveFile(path); });
    act(() => result.current.updateContent(path, latest));
    result.current.refreshFile(path);
    expect(readFile).toHaveBeenCalledTimes(1);

    await act(async () => { void result.current.saveFile(path); });
    expect(writeFile.mock.calls).toEqual([[path, 'first edit']]);

    await act(async () => finishFirst());
    expect(writeFile.mock.calls).toEqual([[path, 'first edit'], [path, latest]]);
    expect(result.current.activeFile).toMatchObject({ savedContent: 'first edit', isDirty: true });

    await act(async () => finishSecond());
    expect(result.current.activeFile).toMatchObject({ content: latest, savedContent: latest, isDirty: false });
  });

  it('ignores a stale refreshFile response that finishes after a newer edit and save', async () => {
    const result = await openNotes();

    // Start a slow refreshFile while the file is clean
    let resolveStaleRefresh!: (content: string) => void;
    readFile.mockReturnValueOnce(new Promise<string>(resolve => { resolveStaleRefresh = resolve; }));
    act(() => result.current.refreshFile(path));

    // User edits and saves before the stale refresh returns
    act(() => result.current.updateContent(path, 'recently saved content'));
    await act(async () => result.current.saveFile(path));
    expect(result.current.activeFile).toMatchObject({
      content: 'recently saved content',
      savedContent: 'recently saved content',
      isDirty: false,
    });

    // Stale refresh finally resolves with old disk content — must NOT overwrite saved content
    await act(async () => {
      resolveStaleRefresh(original);
      await Promise.resolve();
    });
    expect(result.current.activeFile).toMatchObject({
      content: 'recently saved content',
      savedContent: 'recently saved content',
      isDirty: false,
    });
  });

  it('ignores an older refreshFile when a newer refreshFile already completed', async () => {
    const result = await openNotes();

    let resolveOlder!: (content: string) => void;
    let resolveNewer!: (content: string) => void;
    readFile
      .mockReturnValueOnce(new Promise<string>(resolve => { resolveOlder = resolve; }))
      .mockReturnValueOnce(new Promise<string>(resolve => { resolveNewer = resolve; }));

    act(() => result.current.refreshFile(path));
    act(() => result.current.refreshFile(path));

    await act(async () => {
      resolveNewer('newer disk content');
      await Promise.resolve();
    });
    expect(result.current.activeFile?.content).toBe('newer disk content');

    await act(async () => {
      resolveOlder('older disk content');
      await Promise.resolve();
    });
    expect(result.current.activeFile?.content).toBe('newer disk content');
  });
});
