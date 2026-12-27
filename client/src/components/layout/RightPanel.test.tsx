// @vitest-environment happy-dom

import { forwardRef, useImperativeHandle } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS, PROVIDER_ICONS } from '../../providers';
import { RightPanel } from './RightPanel';

vi.mock('../right/CodingAssistant', () => ({
  CodingAssistant: forwardRef(function MockCodingAssistant(_props, ref) {
    useImperativeHandle(ref, () => ({
      focus: vi.fn(),
      injectProactiveMessage: vi.fn(),
      showPendingProactive: vi.fn(() => null),
      notifyEditorActivity: vi.fn(),
    }));
    return <div data-testid="coding-assistant" />;
  }),
}));

vi.mock('../right/SystemView', () => ({
  SystemView: forwardRef(function MockSystemView(_props, ref) {
    useImperativeHandle(ref, () => ({
      lookupByPosition: vi.fn(() => false),
      lookupByPath: vi.fn(() => null),
      selectByPath: vi.fn(() => null),
      hasGraph: vi.fn(() => false),
      focusSelected: vi.fn(),
    }));
    return <div data-testid="system-view" />;
  }),
}));

vi.mock('../right/BuildAssistant', () => ({
  BuildAssistant: () => <div data-testid="build-assistant" />,
}));

vi.mock('../right/MeetingWhiteboard', () => ({
  MeetingWhiteboard: () => <div data-testid="meeting-whiteboard" />,
}));

vi.mock('../../hooks/useIograms', () => ({
  useIograms: () => ({
    iograms: [],
    selected: null,
    suggestion: null,
    contextTier: null,
    gitSource: null,
    graph: { nodes: [], edges: [] },
    setGraph: vi.fn(),
    graphKey: 0,
    loaded: true,
    saving: false,
    saveError: null,
    save: vi.fn(),
    create: vi.fn(),
    select: vi.fn(),
    showMenu: vi.fn(),
    remove: vi.fn(),
    contextInput: vi.fn(),
    refreshGitSource: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderRightPanel(providerId = 'anthropic', modelId?: string) {
  const provider = PROVIDERS.find(p => p.id === providerId)!;
  const model = modelId ?? provider.models[0].id;
  return {
    provider,
    model,
    ...render(
      <RightPanel
        width={340}
        workspacePath="/project"
        activeFilePath={null}
        iogramOpenFiles={[]}
        onWorkspaceOpen={vi.fn()}
        provider={provider}
        model={model}
        setProvider={vi.fn()}
        setModel={vi.fn()}
        runCommandInTerminal={vi.fn()}
        contextNodes={[]}
        onRemoveContextNode={vi.fn()}
        onClearContextNodes={vi.fn()}
      />,
    ),
  };
}

describe('RightPanel model info banner', () => {
  it('does not render the model info pill on the Conversation tab', () => {
    renderRightPanel('anthropic');
    expect(screen.queryByTestId('model-info-pill')).toBeNull();
  });

  it.each(['Build', 'Iogram'] as const)(
    'renders the provider/model pill without legacy text or Opus/GPT notice on the %s tab',
    tabName => {
      renderRightPanel('anthropic', 'claude-sonnet-5-5');

      fireEvent.click(screen.getByRole('button', { name: tabName }));

      const pill = screen.getByTestId('model-info-pill');
      expect(pill.textContent).toBe('Anthropic Claude Sonnet 5.5');
      expect(pill.style.borderRadius).toBe('var(--radius-pill)');
      expect(pill.style.background).toBe('var(--tone-neutral-bg)');
      expect(pill.style.color).toBe('var(--tone-neutral-fg)');

      const img = pill.querySelector('img.provider-logo') as HTMLImageElement | null;
      expect(img).not.toBeNull();
      expect(img!.getAttribute('src')).toBe(PROVIDER_ICONS.anthropic);
      expect(img!.getAttribute('alt')).toBe('');
      expect(img!.getAttribute('aria-hidden')).toBe('true');
      expect(img!.classList.contains('provider-logo--anthropic')).toBe(true);

      expect(screen.queryByText(/Provider:/)).toBeNull();
      expect(screen.queryByText(/Model:/)).toBeNull();
      expect(screen.queryByText(/For best results use Claude Opus\+ or GPT 5\.5\+/)).toBeNull();
    },
  );

  it.each(['anthropic', 'google', 'openai'])(
    'renders the correct icon and labels for %s on Build and Iogram tabs',
    providerId => {
      const { provider } = renderRightPanel(providerId);
      const expectedModel = provider.models[0];

      for (const tabName of ['Build', 'Iogram'] as const) {
        fireEvent.click(screen.getByRole('button', { name: tabName }));

        const pill = screen.getByTestId('model-info-pill');
        expect(pill.textContent).toBe(`${provider.label} ${expectedModel.label}`);

        const img = pill.querySelector('img.provider-logo') as HTMLImageElement | null;
        expect(img).not.toBeNull();
        expect(img!.getAttribute('src')).toBe(PROVIDER_ICONS[providerId]);
        expect(img!.classList.contains(`provider-logo--${providerId}`)).toBe(true);
      }
    },
  );

  it('switches back to the Conversation tab when iodine:reveal-tool-call fires', () => {
    renderRightPanel('anthropic');
    fireEvent.click(screen.getByRole('button', { name: 'Iogram' }));
    expect(screen.getByRole('button', { name: 'Iogram' }).getAttribute('aria-selected')).toBe('true');

    window.dispatchEvent(new CustomEvent('iodine:reveal-tool-call', {
      detail: { conversationId: 'sub-1', rootConversationId: 'root-1', toolCallId: 'tc-1' },
    }));
    expect(screen.getByRole('button', { name: 'Conversation' }).getAttribute('aria-selected')).toBe('true');
  });
});
