// @vitest-environment happy-dom

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopBackgroundSubagents, useBackgroundSubagents } from './useBackgroundSubagents';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, (event: MessageEvent<string>) => void>();
  closed = false;
  constructor(public url: string) { FakeEventSource.instances.push(this); }
  addEventListener(name: string, listener: (event: MessageEvent<string>) => void) { this.listeners.set(name, listener); }
  close() { this.closed = true; }
  emit(name: string, data: unknown) {
    this.listeners.get(name)?.(new MessageEvent(name, { data: typeof data === 'string' ? data : JSON.stringify(data) }));
  }
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useBackgroundSubagents', () => {
  it('streams the active conversation and hands over updates, plans and finish messages', () => {
    const onUpdate = vi.fn();
    const onFinished = vi.fn();
    const onPlan = vi.fn();
    window.addEventListener('iodine:plan', onPlan);
    renderHook(() => useBackgroundSubagents({ conversationId: 'conv-1', workspacePath: '/ws', onUpdate, onFinished }));

    const [source] = FakeEventSource.instances;
    expect(source.url).toContain('/api/agent/subagents/events?conversationId=conv-1');

    source.emit('subagent_update', { id: 'sub-1', status: 'running' });
    source.emit('subagent_update', 'not json');
    source.emit('plan_updated', { body: '# Plan', revision: 'r1', focus: false });
    source.emit('subagent_finished', { message: 'Subagent finished: "A" (sub-1, completed).', notices: [] });

    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith({ id: 'sub-1', status: 'running' });
    expect(onPlan).toHaveBeenCalledTimes(1);
    expect(onFinished).toHaveBeenCalledWith('Subagent finished: "A" (sub-1, completed).');
    window.removeEventListener('iodine:plan', onPlan);
  });

  it('reconnects when the conversation changes and stays closed while disabled', () => {
    const props = { conversationId: 'conv-1', workspacePath: '/ws' as string | null, enabled: true, onUpdate: vi.fn(), onFinished: vi.fn() };
    const { rerender, unmount } = renderHook(p => useBackgroundSubagents(p), { initialProps: props });
    rerender({ ...props, conversationId: 'conv-2' });
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[0].closed).toBe(true);
    expect(FakeEventSource.instances[1].url).toContain('conversationId=conv-2');

    rerender({ ...props, conversationId: 'conv-2', enabled: false });
    expect(FakeEventSource.instances[1].closed).toBe(true);
    rerender({ ...props, conversationId: 'conv-2', workspacePath: null });
    expect(FakeEventSource.instances).toHaveLength(2);
    unmount();
  });
});

describe('stopBackgroundSubagents', () => {
  it('posts the conversation ID and returns how many stopped', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ stopped: 2 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await stopBackgroundSubagents('conv-1')).toBe(2);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/api/agent/subagents/stop');
    expect(JSON.parse(init.body as string)).toEqual({ conversationId: 'conv-1' });
  });
});
