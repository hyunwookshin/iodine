// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS } from '../../providers';
import { SettingsProvider, type SettingsStorage } from '../../settings';
import { CodingAssistant } from './CodingAssistant';

const convApi = vi.hoisted(() => ({
  fetchConversations: vi.fn(),
}));

vi.mock('../../api/conversations', () => ({
  fetchConversations: convApi.fetchConversations,
  fetchConversationById: vi.fn(),
  clearConversations: vi.fn(),
  deleteConversation: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Conversations button in CodingAssistant header', () => {
  it('renders a borderless tonal pill with count badge and toggles aria-pressed', async () => {
    convApi.fetchConversations.mockResolvedValue([
      { id: 'c1', timestamp: 1000, summary: 'First chat', history: [], uiMessages: [] },
      { id: 'c2', timestamp: 2000, summary: 'Second chat', history: [], uiMessages: [] },
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ configured: true, providers: { [PROVIDERS[0].id]: true }, timers: [] }), { status: 200 })));

    const storage: SettingsStorage = { load: () => ({}), save: () => {} };
    const { container } = render(
      <SettingsProvider storage={storage}>
        <CodingAssistant
          workspacePath="/project"
          activeFilePath={null}
          onWorkspaceOpen={vi.fn()}
          provider={PROVIDERS[0]}
          model={PROVIDERS[0].models[0].id}
          setProvider={vi.fn()}
          setModel={vi.fn()}
          contextNodes={[]}
          onRemoveContextNode={vi.fn()}
          onClearContextNodes={vi.fn()}
          graph={{ nodes: [], edges: [] }}
          onOpenIogram={vi.fn()}
        />
      </SettingsProvider>,
    );

    const btn = await waitFor(() => screen.getByRole('button', { name: /Conversations/ })) as HTMLButtonElement;
    expect(btn.type).toBe('button');
    expect(btn.classList.contains('conversations-toggle')).toBe(true);
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.querySelector('.conversations-count')?.textContent).toBe('2');

    const styleText = container.querySelector('style')?.textContent ?? '';
    expect(styleText).toContain('.conversations-toggle');
    expect(styleText).toContain('.conversations-toggle:hover');
    expect(styleText).toContain(".conversations-toggle[aria-pressed='true']");
    expect(styleText).toContain('.conversations-toggle:focus-visible');
    expect(styleText).toContain('var(--focus-ring)');

    fireEvent.click(btn);
    expect(btn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(btn);
    expect(btn.getAttribute('aria-pressed')).toBe('false');
  });
});
