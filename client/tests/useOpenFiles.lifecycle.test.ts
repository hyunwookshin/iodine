// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchExternalFileContent,
  fetchFileContent,
  putExternalFileContent,
  putFileContent,
} from '../src/api/files';
import { sortOpenFilesByStructure, useOpenFiles } from '../src/hooks/useOpenFiles';
import type { FileNode, OpenFile } from '../src/types';

vi.mock('../src/api/files', () => ({
  fetchFileContent: vi.fn(),
  putFileContent: vi.fn(),
  fetchExternalFileContent: vi.fn(),
  putExternalFileContent: vi.fn(),
}));

const mockReadFile = vi.mocked(fetchFileContent);
const mockWriteFile = vi.mocked(putFileContent);
const mockReadExternal = vi.mocked(fetchExternalFileContent);
const mockWriteExternal = vi.mocked(putExternalFileContent);

const fileNode = (path: string): FileNode => ({
  path,
  name: path.split('/').pop() ?? path,
  type: 'file',
  children: null,
});

const dirNode = (path: string): FileNode => ({
  path,
  name: path.split('/').pop() ?? path,
  type: 'directory',
  children: [],
});

beforeEach(() => {
  mockReadFile.mockReset().mockResolvedValue('file body');
  mockWriteFile.mockReset().mockResolvedValue(undefined);
  mockReadExternal.mockReset().mockResolvedValue('external body');
  mockWriteExternal.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

describe('useOpenFiles lifecycle', () => {
  it('opens text, image, PDF, and local files with correct language and skip-fetch behavior', async () => {
    const { result } = renderHook(useOpenFiles);

    await act(async () => {
      await result.current.openFile(fileNode('/ws/Dockerfile'));
      await result.current.openFile(fileNode('/ws/src/App.tsx'));
      await result.current.openFile(fileNode('/ws/assets/logo.PNG'));
      await result.current.openFile(fileNode('/ws/docs/spec.pdf'));
      // Directory nodes passed to openFile are ignored
      await result.current.openFile(dirNode('/ws/src'));
    });

    expect(mockReadFile).toHaveBeenCalledTimes(2);
    const byPath = Object.fromEntries(result.current.openFiles.map(f => [f.path, f]));
    expect(byPath['/ws/Dockerfile'].language).toBe('dockerfile');
    expect(byPath['/ws/src/App.tsx'].language).toBe('typescript');
    expect(byPath['/ws/assets/logo.PNG']).toMatchObject({ isImage: true, content: '' });
    expect(byPath['/ws/docs/spec.pdf']).toMatchObject({ isPdf: true, content: '' });
    expect(byPath['/ws/src']).toBeUndefined();

    // Local directory picker files read from File.text() and save in-memory without putFileContent
    const localFile = { text: vi.fn().mockResolvedValue('local content') } as unknown as File;
    act(() => { result.current.setLocalFileMap(new Map([['/local/a.py', localFile]])); });
    await act(async () => { await result.current.openFile(fileNode('/local/a.py')); });
    expect(byPath['/local/a.py']).toBeUndefined();
    expect(result.current.activeFile).toMatchObject({ path: '/local/a.py', content: 'local content', language: 'python' });

    act(() => { result.current.updateContent('/local/a.py', 'edited local'); });
    expect(result.current.activeFile?.isDirty).toBe(true);
    await act(async () => { await result.current.saveFile('/local/a.py'); });
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(result.current.activeFile).toMatchObject({ savedContent: 'edited local', isDirty: false });
  });

  it('deduplicates concurrent openFile calls for the same path', async () => {
    let resolveRead!: (val: string) => void;
    mockReadFile.mockReturnValueOnce(new Promise<string>(r => { resolveRead = r; }));

    const { result } = renderHook(useOpenFiles);
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.openFile(fileNode('/ws/a.ts'));
      p2 = result.current.openFile(fileNode('/ws/a.ts'));
    });

    expect(mockReadFile).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRead('hello');
      await Promise.all([p1, p2]);
    });
    expect(result.current.openFiles).toHaveLength(1);
  });

  it('opens external files, directories, and URLs with deduplication', async () => {
    const { result } = renderHook(useOpenFiles);

    await act(async () => {
      await result.current.openExternalFile('/tmp/outside.json');
    });
    await act(async () => {
      await result.current.openExternalFile('/tmp/outside.json');
    });
    expect(mockReadExternal).toHaveBeenCalledTimes(1);
    expect(result.current.activeFile).toMatchObject({ path: '/tmp/outside.json', isExternal: true, language: 'json' });

    act(() => { result.current.updateContent('/tmp/outside.json', '{"ok":true}'); });
    await act(async () => { await result.current.saveFile('/tmp/outside.json'); });
    expect(mockWriteExternal).toHaveBeenCalledWith('/tmp/outside.json', '{"ok":true}');

    act(() => { result.current.openDirectory(dirNode('/ws/src')); });
    expect(result.current.activeFile).toMatchObject({ path: '/ws/src', isDirectory: true });

    act(() => {
      result.current.openUrl('https://example.com/docs');
      result.current.openUrl('not-a-valid-url');
    });
    expect(result.current.openFiles.find(f => f.path === '__url__:https://example.com/docs')?.name).toBe('example.com');
    expect(result.current.openFiles.find(f => f.path === '__url__:not-a-valid-url')?.name).toBe('not-a-valid-url');
  });

  it('closes files, unedited files, and all files while updating activeFilePath cleanly', async () => {
    const { result } = renderHook(useOpenFiles);
    await act(async () => {
      await result.current.openFile(fileNode('/ws/a.ts'));
      await result.current.openFile(fileNode('/ws/b.ts'));
      await result.current.openFile(fileNode('/ws/c.ts'));
    });

    // Mark a.ts dirty, keep b.ts and c.ts clean; insertFileByStructure order is [a.ts, c.ts, b.ts]
    act(() => { result.current.updateContent('/ws/a.ts', 'dirty'); });
    act(() => { result.current.setActiveFilePath('/ws/b.ts'); });

    // Closing active b.ts (index 2) falls back to neighbor at idx - 1 (c.ts at index 1)
    act(() => { result.current.closeFile('/ws/b.ts'); });
    expect(result.current.activeFilePath).toBe('/ws/c.ts');

    // Clean c.ts is active; closeUneditedFiles closes c.ts and activates remaining dirty a.ts
    act(() => { result.current.closeUneditedFiles(); });
    expect(result.current.openFiles.map(f => f.path)).toEqual(['/ws/a.ts']);
    expect(result.current.activeFilePath).toBe('/ws/a.ts');

    act(() => { result.current.closeAllFiles(); });
    expect(result.current.openFiles).toEqual([]);
    expect(result.current.activeFilePath).toBeNull();
  });

  it('reorders tabs within bounds and sorts tabs by structure', async () => {
    const { result } = renderHook(useOpenFiles);
    await act(async () => {
      await result.current.openFile(fileNode('/ws/z.ts'));
      await result.current.openFile(fileNode('/ws/a/b.ts'));
      await result.current.openFile(fileNode('/ws/a/a.ts'));
    });

    // Out-of-bounds / no-op reorder leaves order untouched
    const before = result.current.openFiles.map(f => f.path);
    act(() => {
      result.current.reorderFiles(-1, 1);
      result.current.reorderFiles(0, 99);
      result.current.reorderFiles(1, 1);
    });
    expect(result.current.openFiles.map(f => f.path)).toEqual(before);

    act(() => { result.current.reorderFiles(0, 2); });
    expect(result.current.openFiles.map(f => f.path)).toEqual(['/ws/a/a.ts', '/ws/a/b.ts', '/ws/z.ts'].length ? [before[1], before[2], before[0]] : []);

    const sorted: OpenFile[] = sortOpenFilesByStructure(result.current.openFiles);
    act(() => { result.current.setSortedFiles(sorted); });
    expect(result.current.openFiles.map(f => f.path)).toEqual(['/ws/a/a.ts', '/ws/a/b.ts', '/ws/z.ts']);
  });

  it('handles iodine:plan events with focus and previous-revision guards', async () => {
    const { result } = renderHook(useOpenFiles);

    // Background plan update without existing tab does not open a tab when focus=false
    act(() => {
      window.dispatchEvent(new CustomEvent('iodine:plan', { detail: { body: '# v1', revision: 'r1', focus: false } }));
    });
    expect(result.current.openFiles).toHaveLength(0);

    // Focus=true opens and activates the Plan tab
    act(() => {
      window.dispatchEvent(new CustomEvent('iodine:plan', { detail: { body: '# v1', revision: 'r1', focus: true } }));
    });
    expect(result.current.activeFile).toMatchObject({ path: 'iodine://plan', plan: { body: '# v1', revision: 'r1' } });

    // Stale previous revision is ignored
    act(() => {
      window.dispatchEvent(new CustomEvent('iodine:plan', { detail: { body: '# stale', revision: 'r2', previous: 'r0', focus: false } }));
    });
    expect(result.current.activeFile?.plan).toEqual({ body: '# v1', revision: 'r1' });

    // Matching previous revision updates the tab
    act(() => {
      window.dispatchEvent(new CustomEvent('iodine:plan', { detail: { body: '# v2', revision: 'r2', previous: 'r1', focus: false } }));
    });
    expect(result.current.activeFile?.plan).toEqual({ body: '# v2', revision: 'r2' });
  });
});
