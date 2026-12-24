// @vitest-environment happy-dom

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS } from '../../providers';
import { SettingsProvider, type SettingsStorage } from '../../settings';
import { CodingAssistant } from './CodingAssistant';

const EXPECTED_ICONS: Record<string, string> = {
  anthropic: '/icons/claude-icon.svg',
  google: '/icons/gemini-icon.svg',
  openai: '/icons/openai-icon.svg',
};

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

function renderWithProvider(providerId: string) {
  const provider = PROVIDERS.find(p => p.id === providerId)!;
  convApi.fetchConversations.mockResolvedValue([]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ configured: true, providers: { [provider.id]: true }, timers: [] }), { status: 200 })),
  );

  const storage: SettingsStorage = { load: () => ({}), save: () => {} };
  return render(
    <SettingsProvider storage={storage}>
      <CodingAssistant
        workspacePath="/project"
        activeFilePath={null}
        onWorkspaceOpen={vi.fn()}
        provider={provider}
        model={provider.models[0].id}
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
}

describe('Provider logo in CodingAssistant header', () => {
  it.each(['anthropic', 'google', 'openai'])(
    'renders the %s logo immediately before the provider select with aria-hidden and theme classes',
    async providerId => {
      const { container } = renderWithProvider(providerId);

      await waitFor(() => {
        expect(convApi.fetchConversations).toHaveBeenCalled();
      });

      const img = container.querySelector('img.provider-logo') as HTMLImageElement | null;
      expect(img).not.toBeNull();
      expect(img!.getAttribute('src')).toBe(EXPECTED_ICONS[providerId]);
      expect(img!.getAttribute('alt')).toBe('');
      expect(img!.getAttribute('aria-hidden')).toBe('true');
      expect(img!.classList.contains('provider-logo')).toBe(true);
      expect(img!.classList.contains(`provider-logo--${providerId}`)).toBe(true);

      const select = img!.nextElementSibling as HTMLSelectElement | null;
      expect(select).not.toBeNull();
      expect(select!.tagName).toBe('SELECT');
      expect(select!.value).toBe(providerId);
    },
  );

  it('includes dark-mode muted monochrome and light-mode muted color CSS rules', async () => {
    const { container } = renderWithProvider('anthropic');

    await waitFor(() => {
      expect(convApi.fetchConversations).toHaveBeenCalled();
    });

    const styleText = container.querySelector('style')?.textContent ?? '';
    expect(styleText).toContain('.provider-logo');
    expect(styleText).toContain('.provider-logo--anthropic { filter: grayscale(1) brightness(1.05); opacity: 0.68; }');
    expect(styleText).toContain('.provider-logo--google { filter: grayscale(1) brightness(0.88); opacity: 0.72; }');
    expect(styleText).toContain('.provider-logo--openai { filter: invert(1); opacity: 0.68; }');
    expect(styleText).toContain(":root[data-theme='light'] .provider-logo--anthropic { filter: saturate(0.65); opacity: 0.85; }");
    expect(styleText).toContain(":root[data-theme='light'] .provider-logo--google { filter: saturate(0.72) contrast(0.95); opacity: 0.88; }");
    expect(styleText).toContain(":root[data-theme='light'] .provider-logo--openai { filter: none; opacity: 0.68; }");
  });
});
