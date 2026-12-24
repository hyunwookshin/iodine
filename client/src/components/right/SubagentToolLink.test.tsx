// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UIBlock } from '../../types';
import { SUBAGENT_STALE_MS, ToolBlock, resolveSubagentId } from './CodingAssistant';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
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

describe('subagent activity on its tool block', () => {
  const activity = () => screen.getByTestId('subagent-activity').getAttribute('data-state');

  it('spins while updates arrive, then shows "…" after 30 seconds without one', () => {
    vi.useFakeTimers();
    const { rerender } = render(<ToolBlock block={runningFork} subagentId="sub-123" subagentActivity={{ lastUpdateAt: Date.now() }} workspacePath="/ws" />);
    expect(activity()).toBe('active');
    expect(screen.queryByText('running…')).toBeNull();

    act(() => { vi.advanceTimersByTime(SUBAGENT_STALE_MS - 1000); });
    expect(activity()).toBe('active');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(activity()).toBe('stale');
    expect(screen.getByTestId('subagent-activity').textContent).toBe('…');

    // A new update starts the spinner again.
    rerender(<ToolBlock block={runningFork} subagentId="sub-123" subagentActivity={{ lastUpdateAt: Date.now() }} workspacePath="/ws" />);
    expect(activity()).toBe('active');
  });

  it('shows activity for a parallel subagent whose fork block already returned', () => {
    const returnedFork: ToolUiBlock = { ...runningFork, pending: false, result: 'Forked "Review diff" [subagent:sub-123]' };
    const { rerender } = render(<ToolBlock block={returnedFork} subagentActivity={{ lastUpdateAt: Date.now() - SUBAGENT_STALE_MS - 1 }} workspacePath="/ws" />);
    expect(activity()).toBe('stale');
    expect(screen.queryByText('✓')).toBeNull();

    // Once the subagent stops running, the block is just done.
    rerender(<ToolBlock block={returnedFork} workspacePath="/ws" />);
    expect(screen.queryByTestId('subagent-activity')).toBeNull();
    expect(screen.getByText('✓')).toBeTruthy();
  });
});

