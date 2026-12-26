// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DiffLine, WorkingDiff } from '../../api/files';
import { ChangesView, diffFileAsText, lineToOpen } from './ChangesView';

afterEach(cleanup);

const DIFF: WorkingDiff = {
  repo: true,
  files: [
    { path: 'src/a.ts', status: 'modified', additions: 1, deletions: 2, hunks: [{ header: '@@ -4,4 +4,3 @@ fn', oldStart: 4, newStart: 4, lines: [
      { type: 'context', text: 'keep', oldLine: 4, newLine: 4 },
      { type: 'del', text: 'gone one', oldLine: 5 },
      { type: 'del', text: 'gone two', oldLine: 6 },
      { type: 'add', text: 'replacement', newLine: 5 },
    ] }] },
    { path: 'src/removed.ts', status: 'deleted', additions: 0, deletions: 1, hunks: [{ header: '@@ -1 +0,0 @@', oldStart: 1, newStart: 0, lines: [
      { type: 'del', text: 'last words', oldLine: 1 },
    ] }] },
    { path: 'logo.png', status: 'added', binary: true, additions: 0, deletions: 0, hunks: [] },
  ],
};

describe('lineToOpen', () => {
  const lines: DiffLine[] = DIFF.files[0].hunks[0].lines;
  it('opens a row at its new line, and a deletion at the line that now follows it', () => {
    expect(lineToOpen(lines, 0, 4)).toBe(4);
    expect(lineToOpen(lines, 1, 4)).toBe(5);
    expect(lineToOpen(lines, 3, 4)).toBe(5);
    expect(lineToOpen([{ type: 'del', text: 'x', oldLine: 9 }], 0, 0)).toBe(1);
  });
});

describe('ChangesView', () => {
  it('lists files with counts, opens clicked lines, and leaves deleted or binary files unclickable', () => {
    const onOpenLine = vi.fn();
    render(<ChangesView diff={DIFF} focus={null} onOpenLine={onOpenLine} />);
    expect(screen.getByText(/3 files changed since HEAD/)).toBeTruthy();

    fireEvent.click(screen.getByText('gone two'));
    expect(onOpenLine).toHaveBeenCalledWith('src/a.ts', 5);
    fireEvent.click(screen.getByText('last words'));
    expect(onOpenLine).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Binary file not shown.')).toBeTruthy();
  });

  it('collapses one file or all of them', () => {
    render(<ChangesView diff={DIFF} focus={null} onOpenLine={vi.fn()} />);
    const header = screen.getByRole('button', { name: /src\/a\.ts/ });
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('replacement')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(screen.getByText('replacement')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(screen.queryByText('replacement')).toBeNull();
    expect(screen.queryByText('last words')).toBeNull();
  });

  it('says when there is nothing to show, and renders a file as text for the assistant', () => {
    render(<ChangesView diff={{ repo: true, files: [] }} focus={null} onOpenLine={vi.fn()} />);
    expect(within(screen.getByTestId('changes-view')).getByText('No uncommitted changes since HEAD.')).toBeTruthy();
    expect(diffFileAsText(DIFF.files[0])).toBe([
      'Uncommitted changes to src/a.ts (modified) against git HEAD:',
      '@@ -4,4 +4,3 @@ fn',
      ' keep',
      '-gone one',
      '-gone two',
      '+replacement',
    ].join('\n'));
  });
});
