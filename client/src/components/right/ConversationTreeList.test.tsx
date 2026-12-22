// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationRecord } from '../../api/conversations';
import { ConversationTreeList } from './ConversationTreeList';

afterEach(cleanup);

function conv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    timestamp: 1700000000000,
    history: [{ role: 'user', content: 'hi' }],
    uiMessages: [],
    ...overrides,
  };
}

const sampleTree: ConversationRecord[] = [
  conv({ id: 'root-1', timestamp: 3000, summary: 'Refactor auth flow' }),
  conv({ id: 'root-2', timestamp: 2000, summary: 'Legacy chat no children' }),
  conv({ id: 'child-1', parentId: 'root-1', rootId: 'root-1', depth: 1, runtime: 'local', model: 'gemini-4-hydrogen', status: 'completed', timestamp: 3100, summary: 'Audit token helper' }),
  conv({ id: 'child-2', parentId: 'root-1', rootId: 'root-1', depth: 1, runtime: 'local', model: 'gpt-6-luna', status: 'completed', timestamp: 3200, summary: 'Update middleware' }),
  conv({ id: 'grand-1', parentId: 'child-1', rootId: 'root-1', depth: 2, runtime: 'local', model: 'gemini-4-hydrogen', status: 'completed', timestamp: 3150, summary: 'Inspect JWT parser' }),
];

describe('ConversationTreeList', () => {
  it('folds children by default and hides chevron on childless chats', () => {
    const onSelect = vi.fn();
    render(
      <ConversationTreeList
        conversations={sampleTree}
        formatDate={() => 'Today'}
        onSelectConversation={onSelect}
        onDeleteConversation={vi.fn()}
      />,
    );

    expect(screen.getByText('Refactor auth flow')).toBeTruthy();
    expect(screen.getByText('Legacy chat no children')).toBeTruthy();
    expect(screen.queryByText('Audit token helper')).toBeNull();
    expect(screen.queryByText('Inspect JWT parser')).toBeNull();

    // Root with children has a chevron; childless root does not
    expect(screen.getByRole('button', { name: /Expand subagents of Refactor auth flow/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Legacy chat no children/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Expand subagents of Legacy chat no children/i })).toBeNull();
  });

  it('clicking tile selects chat without expanding; clicking only chevron expands and grays out outside scope', () => {
    const onSelect = vi.fn();
    const { container } = render(
      <ConversationTreeList
        conversations={sampleTree}
        formatDate={() => 'Today'}
        onSelectConversation={onSelect}
        onDeleteConversation={vi.fn()}
      />,
    );

    // Clicking the tile opens the chat and does NOT expand children
    fireEvent.click(screen.getByText('Refactor auth flow'));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'root-1' }));
    expect(screen.queryByText('Audit token helper')).toBeNull();

    // Clicking ONLY the chevron expands immediate children without selecting the root tile
    fireEvent.click(screen.getByRole('button', { name: /Expand subagents of Refactor auth flow/i }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Audit token helper')).toBeTruthy();
    expect(screen.getByText('Update middleware')).toBeTruthy();
    expect(screen.queryByText('Inspect JWT parser')).toBeNull();

    // Scope highlighting: root-1 + child-1 + child-2 are in scope; root-2 is dimmed (but still clickable)
    expect(container.querySelector('[data-conversation-id="root-1"]')?.getAttribute('data-dimmed')).toBe('false');
    expect(container.querySelector('[data-conversation-id="child-1"]')?.getAttribute('data-dimmed')).toBe('false');
    expect(container.querySelector('[data-conversation-id="child-2"]')?.getAttribute('data-dimmed')).toBe('false');
    expect(container.querySelector('[data-conversation-id="root-2"]')?.getAttribute('data-dimmed')).toBe('true');

    // Dimmed chat is still accessible
    fireEvent.click(screen.getByText('Legacy chat no children'));
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'root-2' }));
  });

  it('expands grandchildren recursively, shifts scope, hides chevron on grandchildren, and renders ancestry bar', () => {
    const { container } = render(
      <ConversationTreeList
        conversations={sampleTree}
        formatDate={() => 'Today'}
        onSelectConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );

    // Expand root-1 -> child-1 & child-2 appear
    fireEvent.click(screen.getByRole('button', { name: /Expand subagents of Refactor auth flow/i }));
    // child-2 has no children -> no chevron
    expect(screen.queryByRole('button', { name: /Expand subagents of Update middleware/i })).toBeNull();
    // Expand child-1 -> grand-1 appears
    fireEvent.click(screen.getByRole('button', { name: /Expand subagents of Audit token helper/i }));
    expect(screen.getByText('Inspect JWT parser')).toBeTruthy();
    // Grandchild has no chevron
    expect(screen.queryByRole('button', { name: /Expand subagents of Inspect JWT parser/i })).toBeNull();

    // Scope shifted to (child-1 + grand-1); root-1, child-2, and root-2 are dimmed
    expect(container.querySelector('[data-conversation-id="child-1"]')?.getAttribute('data-dimmed')).toBe('false');
    expect(container.querySelector('[data-conversation-id="grand-1"]')?.getAttribute('data-dimmed')).toBe('false');
    expect(container.querySelector('[data-conversation-id="root-1"]')?.getAttribute('data-dimmed')).toBe('true');
    expect(container.querySelector('[data-conversation-id="child-2"]')?.getAttribute('data-dimmed')).toBe('true');
    expect(container.querySelector('[data-conversation-id="root-2"]')?.getAttribute('data-dimmed')).toBe('true');

    // Ancestry bar shows grandparent -> parent -> subagent count
    const ancestry = screen.getByLabelText('Conversation ancestry');
    expect(ancestry.textContent).toContain('Refactor auth flow');
    expect(ancestry.textContent).toContain('Audit token helper');
  });
});

