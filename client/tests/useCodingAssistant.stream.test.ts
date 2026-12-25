// @vitest-environment happy-dom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from '../src/providers';
import { useCodingAssistant } from '../src/hooks/useCodingAssistant';
import { TIMER_SET_EVENT } from '../src/hooks/useConversationTimers';

const mockApi = vi.hoisted(() => ({
  saveConversation: vi.fn(),
  clearConversations: vi.fn(),
  fetchOverallDiff: vi.fn(),
  readRecentProjects: vi.fn(),
}));

let mockAutoApprove = false;
vi.mock('../src/settings/SettingsContext', () => ({
  useSetting: (key: string) => {
    if (key === 'assistant.autoApproveCommands') return [mockAutoApprove];
    if (key === 'assistant.subagentDelegationLevel') return [3];
    if (key === 'assistant.subagentMaxDepth') return [2];
    if (key === 'assistant.subagentMaxCount') return [3];
    if (key === 'assistant.subagentModels') return [[]];
    if (key === 'assistant.optimizeSubscriptionUsage') return [false];
    if (key === 'assistant.subagentRoles') return [[]];
    return [false];
  },
}));

vi.mock('../src/api/conversations', () => ({
  saveConversation: mockApi.saveConversation,
  clearConversations: mockApi.clearConversations,
}));

vi.mock('../src/api/files', () => ({
  fetchOverallDiff: mockApi.fetchOverallDiff,
}));

vi.mock('../src/recentProjects', () => ({
  readRecentProjects: mockApi.readRecentProjects,
}));

interface StreamHandle {
  emit: (event: string, data: unknown) => Promise<void>;
  close: () => Promise<void>;
  error: (err: Error) => Promise<void>;
}

function setupFetch() {
  const streams: StreamHandle[] = [];
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes('/api/agent/chat')) {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          init?.signal?.addEventListener('abort', () => {
            try { c.error(new Error('Aborted')); } catch { /* already closed */ }
          });
        },
      });
      streams.push({
        emit: async (event: string, data: unknown) => {
          await act(async () => {
            controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          });
        },
        close: async () => {
          await act(async () => {
            try { controller.close(); } catch { /* already closed */ }
          });
        },
        error: async (err: Error) => {
          await act(async () => {
            try { controller.error(err); } catch { /* already closed */ }
          });
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, streams, calls };
}

beforeEach(() => {
  mockAutoApprove = false;
  mockApi.saveConversation.mockReset().mockResolvedValue(undefined);
  mockApi.clearConversations.mockReset().mockResolvedValue(undefined);
  mockApi.fetchOverallDiff.mockReset().mockResolvedValue({ diff: '', lineCount: 0 });
  mockApi.readRecentProjects.mockReset().mockReturnValue([]);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useCodingAssistant streaming & approvals', () => {
  it('streams thought, text, tool_call, web_source, command_output, and tool_result blocks in order', async () => {
    const { streams } = setupFetch();
    const onAssistantReply = vi.fn();
    const onFileTreeRefresh = vi.fn();

    const { result } = renderHook(() =>
      useCodingAssistant(
        DEFAULT_PROVIDER,
        DEFAULT_MODEL,
        '/ws',
        undefined,
        undefined,
        onAssistantReply,
        onFileTreeRefresh,
      ),
    );

    let sendPromise!: Promise<void>;
    act(() => { sendPromise = result.current.sendMessage('Update app'); });
    await waitFor(() => expect(streams).toHaveLength(1));

    await streams[0].emit('thought_delta', { text: 'Thinking...' });
    await streams[0].emit('text_delta', { text: 'Checking ' });
    await streams[0].emit('tool_call', { id: 'tc-1', name: 'write_file', input: { path: 'src/a.ts' } });
    await streams[0].emit('web_source', { url: 'https://example.com', toolCallId: 'tc-1' });
    // Duplicate web_source for same url+toolCallId should be deduplicated
    await streams[0].emit('web_source', { url: 'https://example.com', toolCallId: 'tc-1' });
    await streams[0].emit('tool_result', { tool_use_id: 'tc-1', preview: 'Wrote file', error: false });
    await streams[0].emit('text_delta', { text: 'Done!' });
    await streams[0].emit('done', {});
    await streams[0].close();
    await act(async () => { await sendPromise; });

    expect(onAssistantReply).toHaveBeenCalledWith('Checking Done!', true);

    const assistantMsg = result.current.uiMessages.find(m => m.role === 'assistant');
    expect(assistantMsg?.role === 'assistant' && assistantMsg.isStreaming).toBe(false);
    expect(assistantMsg?.role === 'assistant' && assistantMsg.blocks).toEqual([
      { type: 'thought', content: 'Thinking...' },
      { type: 'text', content: 'Checking ' },
      { type: 'tool', id: 'tc-1', name: 'write_file', input: { path: 'src/a.ts' }, result: 'Wrote file', error: false, pending: false },
      { type: 'web-source', url: 'https://example.com', toolCallId: 'tc-1' },
      { type: 'text', content: 'Done!' },
    ]);

    await waitFor(() => expect(mockApi.saveConversation).toHaveBeenCalledTimes(1));
  });

  it('handles command_approval with chat scope, command_output streaming, and explicit web_approval', async () => {
    const { streams, calls } = setupFetch();
    const { result } = renderHook(() => useCodingAssistant(DEFAULT_PROVIDER, DEFAULT_MODEL, '/ws'));

    let sendPromise!: Promise<void>;
    act(() => { sendPromise = result.current.sendMessage('Run tests and fetch docs'); });
    await waitFor(() => expect(streams).toHaveLength(1));

    await streams[0].emit('command_approval', {
      id: 'cmd-1',
      command: 'npm test',
      reason: 'Run unit tests',
      cwd: '/ws',
      longRunning: false,
      rememberLabel: 'npm test',
    });
    await streams[0].emit('command_output', { id: 'cmd-1', stream: 'stdout', data: '28 passed\n' });
    await streams[0].emit('web_approval', { id: 'web-1', url: 'https://vitest.dev' });

    // Approve cmd-1 for this chat -> posts with remember: false, scope: undefined
    await act(async () => { await result.current.sendApproval('cmd-1', true, 'chat'); });
    const termCall = calls.find(c => c.url.includes('/api/agent/terminal/approval'));
    expect(JSON.parse(String(termCall?.init?.body))).toEqual({ id: 'cmd-1', approved: true, remember: false, scope: undefined });

    // Subsequent command_approval in the same chat is auto-approved, whereas web_approval stays pending
    await streams[0].emit('command_approval', {
      id: 'cmd-2',
      command: 'npm run build',
      reason: 'Verify build',
      cwd: '/ws',
      longRunning: false,
    });

    await waitFor(() => {
      const approvalCalls = calls.filter(c => c.url.includes('/api/agent/terminal/approval'));
      expect(approvalCalls).toHaveLength(2);
    });

    await act(async () => { await result.current.sendWebApproval('web-1', false); });
    const webCall = calls.find(c => c.url.includes('/api/agent/web-fetch/approval'));
    expect(JSON.parse(String(webCall?.init?.body))).toEqual({ id: 'web-1', approved: false });

    await streams[0].emit('done', {});
    await streams[0].close();
    await act(async () => { await sendPromise; });

    const assistantMsg = result.current.uiMessages.find(m => m.role === 'assistant');
    if (assistantMsg?.role !== 'assistant') throw new Error('Expected assistant message');
    const cmd1 = assistantMsg.blocks.find(b => b.type === 'command-approval' && b.id === 'cmd-1');
    const cmd2 = assistantMsg.blocks.find(b => b.type === 'command-approval' && b.id === 'cmd-2');
    const web1 = assistantMsg.blocks.find(b => b.type === 'web-approval' && b.id === 'web-1');
    expect(cmd1).toMatchObject({ status: 'approved', output: '28 passed\n' });
    expect(cmd2).toMatchObject({ status: 'approved', autoApproved: true, autoApprovalReason: 'Approve All is enabled for this chat.' });
    expect(web1).toMatchObject({ status: 'rejected' });
  });

  it('dispatches side-effect SSE events and guards switch_project against workspace changes', async () => {
    const { streams } = setupFetch();
    mockApi.readRecentProjects.mockReturnValue(['/other-project']);
    const onNavigateToLine = vi.fn();
    const onSummaryRequest = vi.fn();
    const planListener = vi.fn();
    const timerListener = vi.fn();
    const commitListener = vi.fn();
    const switchListener = vi.fn();

    window.addEventListener('iodine:plan', planListener);
    window.addEventListener(TIMER_SET_EVENT, timerListener);
    window.addEventListener('iodine:git-commit-compose', commitListener);
    window.addEventListener('iodine:switch-project', switchListener);

    const { result } = renderHook(() =>
      useCodingAssistant(DEFAULT_PROVIDER, DEFAULT_MODEL, '/ws', onNavigateToLine, undefined, undefined, undefined, onSummaryRequest),
    );

    let sendPromise!: Promise<void>;
    act(() => { sendPromise = result.current.sendMessage('Inspect'); });
    await waitFor(() => expect(streams).toHaveLength(1));

    await streams[0].emit('open_file', { path: '/ws/src/App.tsx', line: 5, endLine: 10, startCol: 1, endCol: 12 });
    await streams[0].emit('invoke_summary', { path: '/ws/src/App.tsx' });
    await streams[0].emit('plan_updated', { body: '# Plan', revision: 'r1', focus: true });
    await streams[0].emit('timer_set', { id: 't1', seconds: 30, note: 'Check build' });
    await streams[0].emit('git_commit_compose', { message: 'feat: add tests' });
    await streams[0].emit('subagent_update', { id: 'sub-1', status: 'running', timestamp: 100, history: [], uiMessages: [] });
    await streams[0].emit('switch_project', { index: 1 });
    await streams[0].emit('text_delta', { text: 'Switching' });
    await streams[0].emit('done', {});
    await streams[0].close();
    await act(async () => { await sendPromise; });

    expect(onNavigateToLine).toHaveBeenCalledWith('/ws/src/App.tsx', 5, 10, 1, 12);
    expect(onSummaryRequest).toHaveBeenCalledWith('/ws/src/App.tsx');
    expect(planListener).toHaveBeenCalledTimes(1);
    expect(timerListener).toHaveBeenCalledTimes(1);
    expect((timerListener.mock.calls[0][0] as CustomEvent).detail).toMatchObject({ id: 't1', conversationId: result.current.activeConversationId, workspacePath: '/ws' });
    expect(commitListener).toHaveBeenCalledTimes(1);
    expect(result.current.liveSubagents['sub-1']).toMatchObject({ id: 'sub-1', status: 'running' });
    expect(result.current.subagentUpdatedAt['sub-1']).toBeTypeOf('number');
    expect(switchListener).toHaveBeenCalledTimes(1);
    expect((switchListener.mock.calls[0][0] as CustomEvent).detail).toBe('/other-project');

    window.removeEventListener('iodine:plan', planListener);
    window.removeEventListener(TIMER_SET_EVENT, timerListener);
    window.removeEventListener('iodine:git-commit-compose', commitListener);
    window.removeEventListener('iodine:switch-project', switchListener);
  });

  it('exposes persistence failure state and recovers via retryConversationSave', async () => {
    const { streams } = setupFetch();
    mockApi.saveConversation
      .mockRejectedValueOnce(new Error('Disk full'))
      .mockResolvedValueOnce(undefined);

    const { result } = renderHook(() => useCodingAssistant(DEFAULT_PROVIDER, DEFAULT_MODEL, '/ws'));

    let sendPromise!: Promise<void>;
    act(() => { sendPromise = result.current.sendMessage('Hello'); });
    await waitFor(() => expect(streams).toHaveLength(1));
    await streams[0].emit('text_delta', { text: 'World' });
    await streams[0].emit('done', {});
    await streams[0].close();
    await act(async () => { await sendPromise; });

    await waitFor(() => expect(result.current.conversationPersistenceError).toBe('Disk full'));
    expect(result.current.canRetryConversationSave).toBe(true);

    act(() => { result.current.retryConversationSave(); });

    await waitFor(() => expect(result.current.conversationPersistenceError).toBeNull());
    expect(result.current.canRetryConversationSave).toBe(false);
    expect(mockApi.saveConversation).toHaveBeenCalledTimes(2);
  });

  it('handles SSE error events, loadConversation, and clearMessages', async () => {
    const { streams } = setupFetch();
    const { result } = renderHook(() => useCodingAssistant(DEFAULT_PROVIDER, DEFAULT_MODEL, '/ws'));

    let sendPromise!: Promise<void>;
    act(() => { sendPromise = result.current.sendMessage('First'); });
    await waitFor(() => expect(streams).toHaveLength(1));
    await streams[0].emit('error', { message: 'Model overloaded' });
    await streams[0].close();
    await act(async () => { await sendPromise; });

    const errMsg = result.current.uiMessages.find(m => m.role === 'assistant');
    expect(errMsg?.role === 'assistant' && errMsg.blocks.at(-1)).toEqual({ type: 'text', content: 'Error: Model overloaded' });

    const initialId = result.current.activeConversationId;
    act(() => {
      result.current.loadConversation({
        id: 'loaded-1',
        timestamp: 123,
        history: [{ role: 'user', content: 'Saved prompt' }],
        uiMessages: [{ id: 'u1', role: 'user', content: 'Saved prompt', timestamp: 123 }],
        summary: 'Saved thread',
      });
    });

    expect(result.current.activeConversationId).toBe('loaded-1');
    expect(result.current.uiMessages).toHaveLength(1);
    expect(result.current.history).toHaveLength(1);

    act(() => { result.current.clearMessages(); });
    expect(result.current.activeConversationId).not.toBe('loaded-1');
    expect(result.current.activeConversationId).not.toBe(initialId);
    expect(result.current.uiMessages).toEqual([]);
    expect(result.current.history).toEqual([]);
  });
});
