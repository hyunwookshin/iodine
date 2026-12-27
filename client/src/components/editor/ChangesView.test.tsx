// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkingDiff } from '../../api/files';
import { ChangesView, type RevealToolCallDetail } from './ChangesView';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const attributedDiff: WorkingDiff = {
  repo: true,
  files: [
    {
      path: 'Makefile',
      status: 'modified',
      additions: 4,
      deletions: 1,
      hunks: [
        {
          header: '@@ -1,4 +1,7 @@',
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: 'context', text: 'CC = gcc', oldLine: 1, newLine: 1 },
            { type: 'del', text: 'CFLAGS = -O2', oldLine: 2, writer: 'edit:tc-test' },
            { type: 'add', text: 'CFLAGS = -O2 -Wall -g', newLine: 2, writer: 'edit:tc-test', over: ['edit:tc-rev'] },
            { type: 'add', text: 'TEST_FLAGS = -DTEST', newLine: 3, writer: 'edit:tc-test' },
            { type: 'add', text: 'SRCS = main.c util.c', newLine: 4, writer: 'edit:tc-rev', ambiguous: true },
            { type: 'add', text: '# user comment', newLine: 5, writer: 'user' },
            { type: 'add', text: '# external line', newLine: 6, writer: 'external' },
          ],
        },
      ],
    },
  ],
  writers: {
    'edit:tc-test': {
      kind: 'tool',
      label: 'Test Writer',
      roleId: 'test-writer',
      runtime: 'local',
      conversationId: 'sub-test-1',
      rootConversationId: 'root-1',
      toolCallId: 'tc-test',
      toolName: 'edit_file',
    },
    'edit:tc-rev': {
      kind: 'tool',
      label: 'Code Reviewer',
      roleId: 'code-reviewer',
      runtime: 'claude-code',
      conversationId: 'sub-rev-1',
      rootConversationId: 'root-1',
      toolCallId: 'tc-rev',
      toolName: 'Edit',
      ambiguous: true,
      ambiguousWith: 'Parent agent',
    },
    user: { kind: 'user', label: 'You' },
    external: { kind: 'external', label: 'External' },
  },
};

describe('ChangesView attribution chips & gutters', () => {
  it('renders writer chips ordered by line count, gutter strips, over/ambiguous tooltips, and dispatches iodine:reveal-tool-call', () => {
    const revealEvents: RevealToolCallDetail[] = [];
    const listener = (e: Event) => {
      revealEvents.push((e as CustomEvent<RevealToolCallDetail>).detail);
    };
    window.addEventListener('iodine:reveal-tool-call', listener);

    const onOpenLine = vi.fn();
    const { container } = render(
      <ChangesView diff={attributedDiff} focus={null} onOpenLine={onOpenLine} />,
    );

    const chips = [...container.querySelectorAll<HTMLElement>('[data-attribution-chip]')];
    expect(chips.map(c => c.getAttribute('data-attribution-chip'))).toEqual([
      'edit:tc-test', // 3 lines (1 del + 2 add)
      'edit:tc-rev',  // 1 line
      'external',     // 1 line
      'user',         // 1 line
    ]);

    // Test Writer chip shows count ×3, over tooltip, and is a clickable button
    const testChip = chips[0];
    expect(testChip.tagName).toBe('BUTTON');
    expect(testChip.textContent).toContain('Test Writer ×3');
    expect(testChip.title).toContain('over Code Reviewer');

    // Ambiguous chip gets dotted underline and tooltip warning
    const revChip = chips[1];
    expect(revChip.getAttribute('data-ambiguous')).toBe('true');
    expect(revChip.title).toContain('may include changes by Parent agent');

    // You and External chips are NOT clickable buttons
    expect(chips[2].tagName).toBe('SPAN');
    expect(chips[3].tagName).toBe('SPAN');

    // Clicking an agent chip dispatches iodine:reveal-tool-call without opening the file
    fireEvent.click(testChip);
    expect(revealEvents).toEqual([
      { conversationId: 'sub-test-1', rootConversationId: 'root-1', toolCallId: 'tc-test' },
    ]);
    expect(onOpenLine).not.toHaveBeenCalled();

    // Gutter strips: solid for normal lines, dotted for ambiguous lines
    const clobberedRow = container.querySelector<HTMLElement>('[data-new-line="2"]')!;
    expect(clobberedRow.getAttribute('data-line-writer')).toBe('edit:tc-test');
    expect(clobberedRow.title).toContain('Test Writer, over Code Reviewer');
    expect(clobberedRow.style.borderLeftStyle).toBe('solid');

    const ambiguousRow = container.querySelector<HTMLElement>('[data-new-line="4"]')!;
    expect(ambiguousRow.getAttribute('data-line-ambiguous')).toBe('true');
    expect(ambiguousRow.style.borderLeftStyle).toBe('dotted');

    window.removeEventListener('iodine:reveal-tool-call', listener);
  });

  it('gracefully renders hunks without chips when writers map is omitted', () => {
    const plainDiff: WorkingDiff = {
      repo: true,
      files: [
        {
          path: 'plain.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: '@@ -1,1 +1,2 @@',
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: 'context', text: 'a', oldLine: 1, newLine: 1 },
                { type: 'add', text: 'b', newLine: 2 },
              ],
            },
          ],
        },
      ],
    };
    const { container } = render(<ChangesView diff={plainDiff} focus={null} onOpenLine={vi.fn()} />);
    expect(screen.getByText('plain.ts')).toBeTruthy();
    expect(container.querySelectorAll('[data-attribution-chip]')).toHaveLength(0);
  });
});
