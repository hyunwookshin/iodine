// @vitest-environment happy-dom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOursVersion,
  buildTheirsVersion,
  conflictResultKey,
  extractBranchNames,
  hasConflictMarkers,
} from '../src/utils/mergeConflict';

const mockApi = vi.hoisted(() => ({
  putFileContent: vi.fn(),
}));

vi.mock('../src/api/files', () => ({
  putFileContent: mockApi.putFileContent,
}));

vi.mock('@monaco-editor/react', () => ({
  default: ({ value }: { value: string }) => React.createElement('pre', { 'data-testid': 'monaco-pane' }, value),
  DiffEditor: ({ original, modified }: { original: string; modified: string }) =>
    React.createElement('div', { 'data-testid': 'diff-pane', 'data-original': original, 'data-modified': modified }),
}));

import MergeConflictView from '../src/components/editor/MergeConflictView';

beforeEach(() => {
  localStorage.clear();
  mockApi.putFileContent.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('mergeConflict utils', () => {
  it('detects complete conflict markers and extracts branch names with fallbacks', () => {
    expect(hasConflictMarkers('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat')).toBe(true);
    expect(hasConflictMarkers('<<<<<<< HEAD\na\n=======\nb')).toBe(false);

    expect(extractBranchNames('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> origin/main')).toEqual({
      ours: 'HEAD',
      theirs: 'origin/main',
    });
    expect(extractBranchNames('no markers')).toEqual({ ours: 'Ours', theirs: 'Theirs' });
  });

  it('builds ours and theirs versions across 2-way, diff3 base, and multi-conflict files', () => {
    const diff3Content = [
      'header',
      '<<<<<<< HEAD',
      'ours-1',
      '||||||| merged common ancestors',
      'base-1',
      '=======',
      'theirs-1',
      '>>>>>>> feat',
      'middle',
      '<<<<<<< HEAD',
      'ours-2',
      '=======',
      'theirs-2',
      '>>>>>>> feat',
      'footer',
    ].join('\n');

    expect(buildOursVersion(diff3Content)).toBe(['header', 'ours-1', 'middle', 'ours-2', 'footer'].join('\n'));
    expect(buildTheirsVersion(diff3Content)).toBe(['header', 'theirs-1', 'middle', 'theirs-2', 'footer'].join('\n'));
  });
});

describe('MergeConflictView', () => {
  const conflict = '<<<<<<< HEAD\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> dev';

  it('loads localStorage draft, saves resolved content, and clears draft on success', async () => {
    localStorage.setItem(conflictResultKey('/ws/a.ts'), 'const x = 3;');
    let finishSave!: () => void;
    mockApi.putFileContent.mockReturnValueOnce(new Promise<void>(r => { finishSave = r; }));

    const onSaved = vi.fn();
    render(
      React.createElement(MergeConflictView, {
        conflictContent: conflict,
        filePath: '/ws/a.ts',
        language: 'typescript',
        theme: 'vs-dark',
        onSaved,
        onClose: vi.fn(),
      }),
    );

    expect(screen.getByTestId('diff-pane').getAttribute('data-modified')).toBe('const x = 3;');
    expect(screen.getByText('HEAD')).toBeTruthy();
    expect(screen.getByText('dev')).toBeTruthy();

    const saveBtn = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    fireEvent.click(saveBtn);
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toBe('Saving…');

    finishSave();
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('const x = 3;'));
    expect(mockApi.putFileContent).toHaveBeenCalledWith('/ws/a.ts', 'const x = 3;');
    expect(localStorage.getItem(conflictResultKey('/ws/a.ts'))).toBeNull();
  });

  it('displays an error message and preserves draft when saving fails', async () => {
    mockApi.putFileContent.mockRejectedValueOnce(new Error('Permission denied'));
    const onSaved = vi.fn();

    render(
      React.createElement(MergeConflictView, {
        conflictContent: conflict,
        filePath: '/ws/b.ts',
        language: 'typescript',
        theme: 'vs-dark',
        onSaved,
        onClose: vi.fn(),
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByText('Save failed')).toBeTruthy());
    expect(onSaved).not.toHaveBeenCalled();
    expect(localStorage.getItem(conflictResultKey('/ws/b.ts'))).toBe(conflict);
  });
});
