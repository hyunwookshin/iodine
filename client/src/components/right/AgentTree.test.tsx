// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationRecord } from '../../api/conversations';
import { AgentTree, agentActivityVerb } from './AgentTree';
import { SUBAGENT_STALE_MS } from './SubagentActivity';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const ROOT = 'root-1';

function sub(id: string, extra: Partial<ConversationRecord> = {}): ConversationRecord {
  return { id, timestamp: 1, history: [], uiMessages: [], parentId: ROOT, rootId: ROOT, runtime: 'local', model: 'gemini-4-hydrogen', status: 'completed', ...extra } as ConversationRecord;
}

function tree(records: ConversationRecord[]) {
  const childrenByParent = new Map<string, ConversationRecord[]>();
  for (const record of records) {
    const list = childrenByParent.get(record.parentId!) ?? [];
    list.push(record);
    childrenByParent.set(record.parentId!, list);
  }
  return childrenByParent;
}

const reviewer = sub('sub-reviewer', {
  role: { id: 'code-reviewer', title: 'Code Reviewer', description: '', instruction: '', sophistication: 'advanced', readOnly: true },
  status: 'running',
});
const claude = sub('sub-claude', { runtime: 'claude-code', provider: 'claude-code', model: 'claude-code', status: 'aborted' });
const local = sub('sub-local');
const grandchild = sub('sub-grandchild', { parentId: 'sub-local', runtime: 'antigravity', provider: 'antigravity', model: 'gemini-4-hydrogen' });
const records = [reviewer, claude, local, grandchild];

describe('AgentTree', () => {
  it('shows the parent expanded with its direct children; deeper agents stay collapsed', () => {
    render(<AgentTree rootId={ROOT} childrenByParent={tree(records)} activityOf={() => null} onOpenChat={vi.fn()} />);
    expect(screen.getByTestId('agent-node-root').getAttribute('aria-expanded')).toBe('true');
    for (const record of [reviewer, claude, local]) expect(screen.getByTestId(`agent-node-${record.id}`)).toBeTruthy();
    expect(screen.queryByTestId('agent-node-sub-grandchild')).toBeNull();
    expect(screen.getByTestId('agent-node-sub-local').textContent).toContain('+1');
  });

  it('uses a role avatar or a robot, colored by runtime, with status markers', () => {
    render(<AgentTree rootId={ROOT} childrenByParent={tree(records)} activityOf={id => (id === 'sub-reviewer' ? { lastUpdateAt: Date.now() } : null)} onOpenChat={vi.fn()} />);
    const reviewerNode = screen.getByTestId('agent-node-sub-reviewer');
    expect(reviewerNode.querySelector('[data-role-avatar="code-reviewer"]')).toBeTruthy();
    expect(within(reviewerNode).getByTestId('subagent-activity').getAttribute('data-state')).toBe('active');

    const claudeNode = screen.getByTestId('agent-node-sub-claude');
    expect(claudeNode.style.color).toBe('var(--color-claude-code)');
    expect(claudeNode.querySelector('[data-role-avatar]')).toBeNull();
    expect((claudeNode.firstElementChild as HTMLElement).style.borderColor).toBe('var(--tone-error-fg)');
    expect(within(claudeNode).queryByTestId('subagent-activity')).toBeNull();

    // Completed: nothing beside the icon, no red outline.
    const localNode = screen.getByTestId('agent-node-sub-local');
    expect(localNode.style.color).toBe('#4ec9b0');
    expect(within(localNode).queryByTestId('subagent-activity')).toBeNull();
    expect((localNode.firstElementChild as HTMLElement).style.borderColor).toBe('transparent');
  });

  it('labels agents by role, else as Subagent (model), under each agent when the tree fits', () => {
    render(<AgentTree rootId={ROOT} childrenByParent={tree(records)} activityOf={() => null} onOpenChat={vi.fn()} />);
    expect(screen.getByTestId('agent-tree').getAttribute('data-labels')).toBe('inline');
    const labelUnder = (id: string) => screen.getByTestId(`agent-node-${id}`).nextElementSibling;
    expect(labelUnder('sub-reviewer')?.textContent).toBe('Code Reviewer');
    expect(labelUnder('sub-claude')?.textContent).toBe('Subagent (claude-code)');
    expect(labelUnder('sub-local')?.textContent).toBe('Subagent (gemini-4-hydrogen)');
    expect(screen.getByTestId('agent-tree').querySelector('.agent-node-label')).toBeNull();
  });

  it('moves labels into hover tooltips when the tree is wider than the panel', () => {
    const widths = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'agent-tree-content' ? 900 : 0;
    });
    const viewport = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'agent-tree' ? 300 : 0;
    });
    try {
      render(<AgentTree rootId={ROOT} childrenByParent={tree(records)} activityOf={() => null} onOpenChat={vi.fn()} />);
      expect(screen.getByTestId('agent-tree').getAttribute('data-labels')).toBe('hover');
      expect(screen.getByTestId('agent-node-sub-reviewer').querySelector('.agent-node-label')?.textContent).toBe('Code Reviewer');
      expect(screen.getByTestId('agent-tree').querySelector('.agent-node-inline-label')).toBeNull();

      // The link still takes a click: expanding shows the label and the link.
      fireEvent.click(screen.getByTestId('agent-node-sub-reviewer'));
      expect(screen.getByTestId('agent-caption-sub-reviewer').textContent).toContain('Open chat →');
    } finally {
      widths.mockRestore();
      viewport.mockRestore();
    }
  });

  it('expands an agent on click: its children, its label and a link to its chat', () => {
    const onOpenChat = vi.fn();
    render(<AgentTree rootId={ROOT} childrenByParent={tree(records)} activityOf={() => null} onOpenChat={onOpenChat} />);
    fireEvent.click(screen.getByTestId('agent-node-sub-local'));

    expect(screen.getByTestId('agent-node-sub-grandchild').style.color).toBe('var(--color-antigravity)');
    const caption = screen.getByTestId('agent-caption-sub-local');
    expect(caption.textContent).toContain('Subagent (gemini-4-hydrogen)');
    fireEvent.click(within(caption).getByRole('button', { name: 'Open chat →' }));
    expect(onOpenChat).toHaveBeenCalledWith('sub-local');

    fireEvent.click(screen.getByTestId('agent-node-sub-local'));
    expect(screen.queryByTestId('agent-node-sub-grandchild')).toBeNull();
    expect(screen.queryByTestId('agent-caption-sub-local')).toBeNull();
  });

  it('keeps siblings in the order they first appeared as their timestamps change', () => {
    const order = () => [...screen.getByTestId('agent-tree').querySelectorAll('[data-testid^="agent-node-sub-"]')].map(n => n.getAttribute('data-testid'));
    const { rerender } = render(<AgentTree rootId={ROOT} childrenByParent={tree([reviewer, claude, local])} activityOf={() => null} onOpenChat={vi.fn()} />);
    const before = order();
    rerender(<AgentTree rootId={ROOT} childrenByParent={tree([local, claude, reviewer, sub('sub-new')])} activityOf={() => null} onOpenChat={vi.fn()} />);
    expect(order()).toEqual([...before, 'agent-node-sub-new']);
  });
});

type Block = Record<string, unknown>;
const lastReply = (...blocks: Block[]) => ({ uiMessages: [
  { id: 'u', role: 'user', content: 'task', timestamp: 1 },
  { id: 'a', role: 'assistant', blocks, timestamp: 2 },
] } as unknown as Partial<ConversationRecord>);
const tool = (name: string): Block => ({ type: 'tool', id: name, name, input: {}, pending: true });

describe('agentActivityVerb', () => {
  it('reads the last block of the latest reply, across Iodine, Claude Code and Antigravity tool names', () => {
    const verbOf = (...blocks: Block[]) => agentActivityVerb(sub('x', lastReply(...blocks)))?.present;
    expect(verbOf(tool('read_file'), tool('edit_file'))).toBe('Editing');
    expect(verbOf(tool('Edit'))).toBe('Editing');
    expect(verbOf(tool('replace_file_content'))).toBe('Editing');
    expect(verbOf(tool('Read'))).toBe('Reading');
    expect(verbOf(tool('search_files'))).toBe('Searching');
    expect(verbOf(tool('Bash'))).toBe('Running a command');
    expect(verbOf(tool('run_command'))).toBe('Running a command');
    expect(verbOf(tool('fork_subagent'))).toBe('Delegating');
    expect(verbOf(tool('manage_task'))).toBe('Planning');
    expect(verbOf(tool('something_new'))).toBe('Working');
    expect(verbOf(tool('edit_file'), { type: 'text', content: 'Here is what I found.' })).toBe('Talking');
    expect(verbOf({ type: 'thought', content: 'Hmm' })).toBe('Thinking');
    expect(verbOf(tool('read_file'), { type: 'text', content: '  ' })).toBe('Reading');
    expect(verbOf()).toBeUndefined();
    expect(agentActivityVerb(sub('x'))).toBeNull();
  });
});

describe('agent activity in the tree', () => {
  it('says "Editing" with a spinner while updates arrive, then "Edited" without one once stale', () => {
    vi.useFakeTimers();
    const editing = sub('sub-editor', { ...lastReply(tool('edit_file')), status: 'running' });
    render(<AgentTree rootId={ROOT} childrenByParent={tree([editing])} activityOf={() => ({ lastUpdateAt: Date.now() })} onOpenChat={vi.fn()} />);
    const node = () => screen.getByTestId('agent-node-sub-editor');
    expect(screen.getByTestId('agent-doing-sub-editor').textContent).toBe('Editing');
    expect(within(node()).getByTestId('subagent-activity').getAttribute('data-state')).toBe('active');

    act(() => { vi.advanceTimersByTime(SUBAGENT_STALE_MS); });
    expect(screen.getByTestId('agent-doing-sub-editor').textContent).toBe('Edited');
    expect(within(node()).queryByTestId('subagent-activity')).toBeNull();
  });

  it('shows no activity for finished agents', () => {
    const done = sub('sub-done', { ...lastReply(tool('edit_file')), status: 'completed' });
    render(<AgentTree rootId={ROOT} childrenByParent={tree([done])} activityOf={() => null} onOpenChat={vi.fn()} />);
    expect(screen.queryByTestId('agent-doing-sub-done')).toBeNull();
  });

  it('puts the activity in the tooltip when labels are hover-only', () => {
    const widths = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'agent-tree-content' ? 900 : 0;
    });
    const viewport = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'agent-tree' ? 300 : 0;
    });
    try {
      const reading = sub('sub-reader', { ...lastReply(tool('Read')), status: 'running', runtime: 'claude-code', provider: 'claude-code', model: 'claude-code' });
      render(<AgentTree rootId={ROOT} childrenByParent={tree([reading])} activityOf={() => ({ lastUpdateAt: Date.now() })} onOpenChat={vi.fn()} />);
      expect(screen.getByTestId('agent-node-sub-reader').querySelector('.agent-node-label')?.textContent).toBe('Subagent (claude-code) · Reading');
    } finally {
      widths.mockRestore();
      viewport.mockRestore();
    }
  });
});

