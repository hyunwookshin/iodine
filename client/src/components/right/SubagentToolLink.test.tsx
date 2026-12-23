// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UIBlock } from '../../types';
import { ToolBlock, resolveSubagentId } from './CodingAssistant';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type ToolUiBlock = UIBlock & { type: 'tool' };

const runningFork: ToolUiBlock = {
  type: 'tool',
  id: 'toolu_fork_1',
  name: 'fork_subagent',
  input: { summary: 'Review diff', task: 'Review the diff' },
  pending: true,
};

describe('linking fork_subagent blocks to their subagent', () => {
  it('finds a running subagent through its fork tool call ID before the result arrives', () => {
    const byToolCall = new Map([['toolu_fork_1', 'sub-123']]);
    expect(resolveSubagentId(runningFork, byToolCall)).toBe('sub-123');
    expect(resolveSubagentId(runningFork, new Map())).toBeNull();
    // A finished fork still reads the ID from its result.
    expect(resolveSubagentId({ ...runningFork, pending: false, result: 'Forked "Review diff" [subagent:sub-999]' }, byToolCall)).toBe('sub-999');
    // Only fork blocks are linked by tool call ID.
    expect(resolveSubagentId({ ...runningFork, name: 'read_file' }, byToolCall)).toBeNull();
  });

  it('shows Inspect on a running fork block and opens the subagent', () => {
    const onOpenSubagent = vi.fn();
    render(
      <ToolBlock
        block={runningFork}
        subagentId="sub-123"
        workspacePath="/ws"
        onOpenSubagent={onOpenSubagent}
      />,
    );
    expect(screen.getByText('running…')).toBeTruthy();
    fireEvent.click(screen.getByTitle('Inspect subagent conversation (read-only)'));
    expect(onOpenSubagent).toHaveBeenCalledWith('sub-123');
  });

  it('shows no Inspect button while the subagent is unknown', () => {
    render(<ToolBlock block={runningFork} workspacePath="/ws" onOpenSubagent={vi.fn()} />);
    expect(screen.queryByTitle('Inspect subagent conversation (read-only)')).toBeNull();
  });
});
