// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsProvider, type SettingsStorage } from '../../settings';
import { PROVIDERS } from '../../providers';
import { useCodingAssistant } from '../../hooks/useCodingAssistant';
import { WebApprovalBlock, WebSourceBlock } from './WebFetchBlocks';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('WebFetchBlocks UI', () => {
  it('shows full URL in one-time approval prompt with only Approve once and Reject buttons', () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const fullUrl = 'https://docs.example.com/reference/v3/authentication?mode=readonly#tokens';

    render(
      <WebApprovalBlock
        block={{ type: 'web-approval', id: 'wa-1', url: fullUrl, status: 'pending' }}
        onApprove={onApprove}
        onReject={onReject}
      />,
    );

    expect(screen.getByText(fullUrl)).toBeTruthy();
    expect(screen.queryByText(/remember/i)).toBeNull();
    expect(screen.queryByText(/approve all/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /approve once/i }));
    expect(onApprove).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /reject/i }));
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it('renders clickable HTTPS web-source link and does not make non-HTTPS URLs clickable', () => {
    render(
      <>
        <WebSourceBlock block={{ type: 'web-source', url: 'https://docs.example.com/guide', toolCallId: 't1' }} />
        <WebSourceBlock block={{ type: 'web-source', url: 'javascript:alert(1)', toolCallId: 't2' }} />
      </>,
    );

    const link = screen.getByRole('link', { name: 'https://docs.example.com/guide' }) as HTMLAnchorElement;
    expect(link.href).toBe('https://docs.example.com/guide');
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');

    expect(screen.queryByRole('link', { name: 'javascript:alert(1)' })).toBeNull();
  });
});

describe('useCodingAssistant web_fetch approval isolation', () => {
  it('keeps web_approval pending even when assistant.autoApproveCommands is enabled, and renders web_source', async () => {
    const sseBody = [
      'event: web_approval\ndata: {"id":"wa-99","url":"https://docs.example.com/api"}\n\n',
      'event: web_source\ndata: {"url":"https://docs.example.com/api","toolCallId":"tc-99"}\n\n',
      'event: text_delta\ndata: {"text":"Done."}\n\n',
      'event: done\ndata: {}\n\n',
    ].join('');

    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/agent/chat')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(sseBody));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Terminal auto-approve is ON globally — web_approval must STILL NOT auto-approve!
    const storage: SettingsStorage = {
      load: () => ({ 'assistant.autoApproveCommands': true }),
      save: () => {},
    };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SettingsProvider storage={storage}>{children}</SettingsProvider>
    );

    const { result } = renderHook(
      () => useCodingAssistant(PROVIDERS[0], PROVIDERS[0].models[0].id, null),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage('Fetch docs');
    });

    const assistantMsg = result.current.uiMessages.find(m => m.role === 'assistant');
    expect(assistantMsg && assistantMsg.role === 'assistant').toBe(true);
    if (assistantMsg?.role === 'assistant') {
      const webApproval = assistantMsg.blocks.find(b => b.type === 'web-approval');
      expect(webApproval).toEqual({
        type: 'web-approval',
        id: 'wa-99',
        url: 'https://docs.example.com/api',
        status: 'pending',
      });
      const webSource = assistantMsg.blocks.find(b => b.type === 'web-source');
      expect(webSource).toEqual({
        type: 'web-source',
        url: 'https://docs.example.com/api',
        toolCallId: 'tc-99',
      });
    }

    // No automatic call to /api/agent/web-fetch/approval or /api/agent/terminal/approval
    const approvalCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/approval'));
    expect(approvalCalls).toHaveLength(0);

    // Explicitly approving via sendWebApproval posts to /api/agent/web-fetch/approval
    await act(async () => {
      await result.current.sendWebApproval('wa-99', true);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/agent/web-fetch/approval'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ id: 'wa-99', approved: true }),
      }),
    );
  });
});

