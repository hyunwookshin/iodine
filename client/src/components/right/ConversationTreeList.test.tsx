// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationRecord } from '../../api/conversations';
import { AncestryBreadcrumb, ConversationTreeList } from './ConversationTreeList';
import { CONVERSATION_ICONS } from './ConversationIcon';
import { ClaudeSessionIdDialog } from './ClaudeSessionIdDialog';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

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

  it('expands grandchildren recursively, shifts scope, hides chevron on grandchildren, and keeps rows in place', () => {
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

    // No header row is inserted above the list, so the chevron just clicked stays under the cursor
    expect(screen.queryByLabelText('Conversation ancestry')).toBeNull();
  });

  it('shows the Gemini model an Antigravity subagent runs, but not the legacy "antigravity" placeholder', () => {
    render(
      <ConversationTreeList
        conversations={[
          conv({ id: 'root-agy', timestamp: 5000, summary: 'Docs pass' }),
          conv({ id: 'sub-agy', parentId: 'root-agy', rootId: 'root-agy', depth: 1, runtime: 'antigravity', provider: 'antigravity', model: 'gemini-4-neon', status: 'completed', antigravityConversationId: 'agy-1', timestamp: 5100, summary: 'Write agy docs' }),
          conv({ id: 'sub-agy-old', parentId: 'root-agy', rootId: 'root-agy', depth: 1, runtime: 'antigravity', provider: 'antigravity', model: 'antigravity', status: 'completed', antigravityConversationId: 'agy-0', timestamp: 5050, summary: 'Older agy run' }),
        ]}
        formatDate={() => 'Today'}
        onSelectConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Expand subagents of Docs pass/i }));

    const row = (id: string) => document.querySelector(`[data-conversation-id="${id}"]`)?.textContent ?? '';
    expect(row('sub-agy')).toContain('· gemini-4-neon');
    expect(row('sub-agy-old')).not.toContain('· antigravity');
  });

  it('shows a role badge on subagents forked with a role', () => {
    render(
      <ConversationTreeList
        conversations={[
          conv({ id: 'root-role', timestamp: 7000, summary: 'Review pass' }),
          conv({
            id: 'sub-role', parentId: 'root-role', rootId: 'root-role', depth: 1, status: 'completed', timestamp: 7100, summary: 'Review diff',
            role: { id: 'code-reviewer', title: 'Code Reviewer', description: 'Reviews diffs', instruction: 'x', sophistication: 'advanced', readOnly: true },
          }),
          conv({ id: 'sub-plain', parentId: 'root-role', rootId: 'root-role', depth: 1, status: 'completed', timestamp: 7050, summary: 'Plain' }),
          conv({
            id: 'sub-custom', parentId: 'root-role', rootId: 'root-role', depth: 1, status: 'completed', timestamp: 7020, summary: 'Timing',
            role: { id: 'timer-agent', title: 'Timer Agent', description: '', instruction: 'x', sophistication: 'basic', readOnly: true },
          }),
        ]}
        formatDate={() => 'Today'}
        onSelectConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Expand subagents of Review pass/i }));
    const badge = screen.getByTestId('role-badge-sub-role');
    expect(badge.textContent).toBe('Code Reviewer');
    expect(badge.querySelector('svg')?.getAttribute('data-role-avatar')).toBe('code-reviewer');
    // Roles without a built-in icon get the plain silhouette.
    expect(screen.getByTestId('role-badge-sub-custom').querySelector('svg')?.getAttribute('data-role-avatar')).toBe('generic');
    expect(screen.queryByTestId('role-badge-sub-plain')).toBeNull();
  });

  it('shows the Claude model a Claude Code subagent runs, but not the legacy "claude-code" placeholder', () => {
    render(
      <ConversationTreeList
        conversations={[
          conv({ id: 'root-cc', timestamp: 6000, summary: 'Parser pass' }),
          conv({ id: 'sub-cc', parentId: 'root-cc', rootId: 'root-cc', depth: 1, runtime: 'claude-code', provider: 'claude-code', model: 'claude-opus-5-5', status: 'completed', claudeSessionId: 'cc-1', timestamp: 6100, summary: 'Review parser' }),
          conv({ id: 'sub-cc-old', parentId: 'root-cc', rootId: 'root-cc', depth: 1, runtime: 'claude-code', provider: 'claude-code', model: 'claude-code', status: 'completed', claudeSessionId: 'cc-0', timestamp: 6050, summary: 'Older cc run' }),
        ]}
        formatDate={() => 'Today'}
        onSelectConversation={vi.fn()}
        onDeleteConversation={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Expand subagents of Parser pass/i }));

    const row = (id: string) => document.querySelector(`[data-conversation-id="${id}"]`)?.textContent ?? '';
    expect(row('sub-cc')).toContain('· claude-opus-5-5');
    expect(row('sub-cc-old')).not.toContain('· claude-code');
  });

  it('marks Claude Code subagents in orange, shows clear error badges on failure, and opens GET ID without selecting the row', () => {
    const onSelect = vi.fn();
    const onGetId = vi.fn();
    const ccTree: ConversationRecord[] = [
      conv({ id: 'root-cc', timestamp: 4000, summary: 'Main feature work' }),
      conv({
        id: 'sub-cc',
        parentId: 'root-cc',
        rootId: 'root-cc',
        depth: 1,
        runtime: 'claude-code',
        provider: 'claude-code',
        model: 'claude-code',
        status: 'completed',
        claudeSessionId: 'cc-session-abc-123',
        timestamp: 4100,
        summary: 'Fix migrations',
      }),
      conv({
        id: 'sub-cc-err',
        parentId: 'root-cc',
        rootId: 'root-cc',
        depth: 1,
        runtime: 'claude-code',
        provider: 'claude-code',
        model: 'claude-code',
        status: 'error',
        claudeSessionId: 'cc-session-err-456',
        timestamp: 4200,
        summary: 'Failed migration',
      }),
    ];

    const { container } = render(
      <ConversationTreeList
        conversations={ccTree}
        formatDate={() => 'Today'}
        onSelectConversation={onSelect}
        onDeleteConversation={vi.fn()}
        onGetClaudeSessionId={onGetId}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Expand subagents of Main feature work/i }));
    const row = container.querySelector('[data-conversation-id="sub-cc"]')!;
    expect(row.getAttribute('data-claude-code')).toBe('true');
    expect(screen.getAllByText('Claude Code')).toHaveLength(2);
    expect(screen.getByTestId('claude-error-badge-sub-cc-err').textContent).toContain('error');

    fireEvent.click(screen.getAllByText('GET ID')[0]);
    expect(onGetId).toHaveBeenCalledTimes(1);
    expect(onGetId).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-cc', claudeSessionId: 'cc-session-abc-123' }));
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('ClaudeSessionIdDialog', () => {
  it('displays session ID and workspace-scoped cd + claude --resume command with copy and Open in Terminal actions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const onClose = vi.fn();
    const onOpenInTerminal = vi.fn();

    render(
      <ClaudeSessionIdDialog
        sessionId="cc-session-abc-123"
        summary="Fix migrations"
        workspacePath="/Users/hshin/my project/app's"
        onClose={onClose}
        onOpenInTerminal={onOpenInTerminal}
      />,
    );

    const expectedResumeCmd = `cd '/Users/hshin/my project/app'\\''s' && env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude --resume cc-session-abc-123`;
    expect(screen.getByTestId('claude-session-id-value').textContent).toBe('cc-session-abc-123');
    expect(screen.getByTestId('claude-resume-command-value').textContent).toBe(expectedResumeCmd);

    fireEvent.click(screen.getByRole('button', { name: 'Copy ID' }));
    expect(writeText).toHaveBeenCalledWith('cc-session-abc-123');

    fireEvent.click(screen.getByRole('button', { name: 'Copy Command' }));
    expect(writeText).toHaveBeenCalledWith(expectedResumeCmd);

    fireEvent.click(screen.getByRole('button', { name: 'Open in Terminal' }));
    expect(onOpenInTerminal).toHaveBeenCalledWith('env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude --resume cc-session-abc-123');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports Antigravity CLI sessions with agy --conversation resume command and Open in agy Terminal', () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const onClose = vi.fn();
    const onOpenInTerminal = vi.fn();

    render(
      <ClaudeSessionIdDialog
        sessionId="agy-conv-789"
        provider="antigravity"
        summary="Audit routes"
        workspacePath="/Users/hshin/wses/iodine"
        onClose={onClose}
        onOpenInTerminal={onOpenInTerminal}
      />,
    );

    const expectedCmd = `cd '/Users/hshin/wses/iodine' && agy --conversation agy-conv-789`;
    expect(screen.getByTestId('claude-session-id-value').textContent).toBe('agy-conv-789');
    expect(screen.getByTestId('claude-resume-command-value').textContent).toBe(expectedCmd);

    fireEvent.click(screen.getByRole('button', { name: 'Copy Command' }));
    expect(writeText).toHaveBeenCalledWith(expectedCmd);

    fireEvent.click(screen.getByRole('button', { name: 'Open in agy Terminal' }));
    expect(onOpenInTerminal).toHaveBeenCalledWith('agy --conversation agy-conv-789');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses the absolute agy path in resume commands when agy is installed but not on PATH', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      installed: true,
      executablePath: '/Users/me/.gemini/bin/agy',
      onPath: false,
      version: '1.6.2',
      authenticated: true,
      authDetail: 'Signed in',
    })));
    const onOpenInTerminal = vi.fn();

    render(
      <ClaudeSessionIdDialog
        sessionId="agy-conv-789"
        provider="antigravity"
        workspacePath="/Users/hshin/wses/iodine"
        onClose={vi.fn()}
        onOpenInTerminal={onOpenInTerminal}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('claude-resume-command-value').textContent)
        .toBe(`cd '/Users/hshin/wses/iodine' && '/Users/me/.gemini/bin/agy' --conversation agy-conv-789`);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open in agy Terminal' }));
    expect(onOpenInTerminal).toHaveBeenCalledWith(`'/Users/me/.gemini/bin/agy' --conversation agy-conv-789`);
  });

  it('renders mapped Lucide icons beside conversation titles, filled dot fallback, and skips external CLI rows', () => {
    expect(Object.keys(CONVERSATION_ICONS)).toHaveLength(100);

    const { container } = render(
      <>
        <ConversationTreeList
          conversations={[
            conv({ id: 'icon-known', timestamp: 5000, summary: 'Fix login bug', icon: 'bug' }),
            conv({ id: 'icon-unknown', timestamp: 4000, summary: 'Mystery task', icon: 'not-a-real-icon' }),
            conv({ id: 'icon-missing', timestamp: 3000, summary: 'Older chat' }),
            conv({ id: 'icon-cc-root', timestamp: 2000, summary: 'Parent with CLI child' }),
            conv({ id: 'icon-cc-sub', parentId: 'icon-cc-root', rootId: 'icon-cc-root', depth: 1, runtime: 'claude-code', provider: 'claude-code', model: 'claude-opus-5-5', status: 'completed', timestamp: 2100, summary: 'Claude Code task', icon: 'bug' }),
            conv({ id: 'icon-agy-sub', parentId: 'icon-cc-root', rootId: 'icon-cc-root', depth: 1, runtime: 'antigravity', provider: 'antigravity', model: 'gemini-4-neon', status: 'completed', timestamp: 2200, summary: 'Antigravity task', icon: 'rocket' }),
          ]}
          formatDate={() => 'Today'}
          onSelectConversation={vi.fn()}
          onDeleteConversation={vi.fn()}
        />
        <AncestryBreadcrumb
          chain={[conv({ id: 'crumb-1', timestamp: 4000, summary: 'Fix login bug', icon: 'shield' })]}
          formatDate={() => 'Today'}
          onSelect={vi.fn()}
        />
      </>,
    );

    expect(
      container.querySelector('[data-conversation-id="icon-known"] [data-conversation-icon]')?.getAttribute('data-conversation-icon'),
    ).toBe('bug');
    const unknownIcon = container.querySelector('[data-conversation-id="icon-unknown"] [data-conversation-icon]');
    expect(unknownIcon?.getAttribute('data-conversation-icon')).toBe('circle-dot');
    expect(unknownIcon?.getAttribute('data-filled-dot')).toBe('true');

    // Older conversations with no icon set render no icon/dot at all until updated
    expect(container.querySelector('[data-conversation-id="icon-missing"] [data-conversation-icon]')).toBeNull();

    expect(
      container.querySelector('[data-ancestry-current="true"] [data-conversation-icon]')?.getAttribute('data-conversation-icon'),
    ).toBe('shield');

    // Expand parent to verify Claude Code & Antigravity subagents keep only their colored dot (no ConversationIcon)
    fireEvent.click(screen.getByRole('button', { name: /Expand subagents of Parent with CLI child/i }));
    expect(container.querySelector('[data-conversation-id="icon-cc-sub"] [data-conversation-icon]')).toBeNull();
    expect(container.querySelector('[data-conversation-id="icon-agy-sub"] [data-conversation-icon]')).toBeNull();
  });
});

