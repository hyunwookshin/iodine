import { afterEach, describe, expect, it, vi } from 'vitest';
import { revertAgentEdit } from './agent';
import { fetchAntigravityStatus, runAntigravityTestRun } from './antigravity';
import { fetchClaudeCodeStatus, runClaudeCodeTestRun } from './claudeCode';
import {
  clearConversations,
  deleteConversation,
  fetchConversationById,
  fetchConversations,
  saveConversation,
  type ConversationRecord,
} from './conversations';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const record = (id = 'conv-1'): ConversationRecord => ({
  id,
  timestamp: 1700000000000,
  history: [{ role: 'user', content: 'hi' }],
  uiMessages: [],
  summary: 'Greeting',
});

describe('conversations API client', () => {
  it('fetches conversations with encoded workspacePath and redactSecrets flag', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([record()]));
    vi.stubGlobal('fetch', fetchMock);

    const list = await fetchConversations('/ws/my project', false);
    expect(list).toHaveLength(1);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.pathname).toBe('/api/conversations');
    expect(parsed.searchParams.get('workspacePath')).toBe('/ws/my project');
    expect(parsed.searchParams.get('redactSecrets')).toBe('false');
  });

  it('fetches a single conversation by ID with proper URI encoding and throws on HTTP error', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(record('a/b?c')))
      .mockResolvedValueOnce(jsonResponse({}, 404));
    vi.stubGlobal('fetch', fetchMock);

    const found = await fetchConversationById('/ws', 'a/b?c');
    expect(found.id).toBe('a/b?c');
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toContain('/api/conversations/a%2Fb%3Fc?');
    expect(url).toContain('redactSecrets=true');

    await expect(fetchConversationById('/ws', 'missing')).rejects.toThrow(
      'Failed to load conversation (HTTP 404)',
    );
  });

  it('saves, deletes, and clears conversations and surfaces HTTP failures', async () => {
    const conv = record('id/1');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    await saveConversation('/ws', conv);
    const [, saveInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(saveInit.method).toBe('POST');
    expect(saveInit.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(saveInit.body))).toEqual({ workspacePath: '/ws', ...conv });

    await deleteConversation('/ws/a b', 'id/1');
    const [delUrl, delInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(delUrl).toContain('/api/conversations/id%2F1?workspacePath=%2Fws%2Fa%20b');
    expect(delInit.method).toBe('DELETE');

    await clearConversations('/ws/a b');
    const [clrUrl, clrInit] = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
    expect(clrUrl).toContain('/api/conversations?workspacePath=%2Fws%2Fa%20b');
    expect(clrInit.method).toBe('DELETE');

    await expect(fetchConversations('/ws')).rejects.toThrow('Failed to load conversations (HTTP 500)');
    await expect(saveConversation('/ws', conv)).rejects.toThrow('Failed to save conversation (HTTP 502)');
    await expect(deleteConversation('/ws', 'x')).rejects.toThrow('Failed to delete conversation (HTTP 503)');
  });

  it('throws on clearConversations HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 500 })));
    await expect(clearConversations('/ws')).rejects.toThrow('Failed to clear conversations (HTTP 500)');
  });
});

describe('agent, antigravity, and claudeCode API clients', () => {
  it('reverts an agent edit and surfaces server or fallback error messages', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ outcome: 'reverted', path: 'src/a.ts' }))
      .mockResolvedValueOnce(jsonResponse({ error: 'File modified since edit' }, 409))
      .mockResolvedValueOnce(jsonResponse({}, 500));
    vi.stubGlobal('fetch', fetchMock);

    await expect(revertAgentEdit('tc-1', true)).resolves.toEqual({ outcome: 'reverted', path: 'src/a.ts' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/api/agent/revert');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ toolCallId: 'tc-1', force: true });

    await expect(revertAgentEdit('tc-2')).rejects.toThrow('File modified since edit');
    await expect(revertAgentEdit('tc-3')).rejects.toThrow('Revert failed');
  });

  it('fetches Antigravity and Claude Code CLI statuses and runs test-runs with optional workspacePath', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ installed: true, executablePath: '/bin/agy', version: '1.0', authenticated: true, authDetail: 'ok' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, conversationId: 'c1', response: 'OK' }))
      .mockResolvedValueOnce(jsonResponse({ installed: true, executablePath: '/bin/claude', version: '2.0', authenticated: true, authDetail: 'ok' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, sessionId: 's1', response: 'OK' }))
      .mockResolvedValueOnce(jsonResponse({}, 500))
      .mockResolvedValueOnce(jsonResponse({}, 502));
    vi.stubGlobal('fetch', fetchMock);

    const agyStatus = await fetchAntigravityStatus();
    expect(agyStatus.installed).toBe(true);
    await expect(runAntigravityTestRun('/repo')).resolves.toMatchObject({ ok: true, conversationId: 'c1' });
    expect(JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({ workspacePath: '/repo' });

    const ccStatus = await fetchClaudeCodeStatus();
    expect(ccStatus.executablePath).toBe('/bin/claude');
    await expect(runClaudeCodeTestRun(null)).resolves.toMatchObject({ ok: true, sessionId: 's1' });
    expect(JSON.parse(String((fetchMock.mock.calls[3] as unknown as [string, RequestInit])[1].body))).toEqual({});

    await expect(runAntigravityTestRun()).rejects.toThrow('Antigravity test run failed (HTTP 500)');
    await expect(fetchClaudeCodeStatus()).rejects.toThrow('Failed to check Claude Code CLI status (HTTP 502)');
  });
});
