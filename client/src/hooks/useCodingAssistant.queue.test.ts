// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCodingAssistant } from './useCodingAssistant';

vi.mock('../settings/SettingsContext', () => ({ useSetting: () => [false] }));
const provider = { id: 'openai' } as Parameters<typeof useCodingAssistant>[0];
afterEach(() => vi.unstubAllGlobals());

function setup() {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const chat = vi.fn((_url: string, init: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({ start(c) {
      streams.push(c);
      init.signal?.addEventListener('abort', () => c.error(new Error('Stopped')));
    } });
    return Promise.resolve({ ok: true, body });
  });
  vi.stubGlobal('fetch', chat);
  const hook = renderHook((path: string | null) => useCodingAssistant(provider, 'test', path), { initialProps: null as string | null });
  const emit = (event: string) => act(async () => {
    const stream = streams[streams.length - 1];
    stream.enqueue(new TextEncoder().encode(`event: ${event}\ndata: {"id":"test","message":"failed"}\n\n`));
    if (event !== 'command_approval') stream.close();
  });
  return { ...hook, chat, emit };
}

it('waits through approval and drains rapid submissions in order with captured context', async () => {
  const { result, chat, emit } = setup();
  const file = { id: 'a', name: 'a.txt', kind: 'text', mimeType: 'text/plain', data: 'abc', size: 3 } as const;
  await act(async () => {
    result.current.enqueueMessage('first');
    result.current.enqueueMessage('remove');
    result.current.enqueueMessage('second', 'a.ts', 'snapshot', ['src'], true, false, 'diff', [file]);
    result.current.enqueueMessage('third');
  });
  act(() => result.current.removeQueuedMessage(result.current.queue.items[0].id));
  await emit('command_approval');
  expect(chat).toHaveBeenCalledTimes(1);
  await emit('done');
  expect(chat).toHaveBeenCalledTimes(2);
  const body = JSON.parse(String(chat.mock.calls[1][1].body));
  expect(body).toMatchObject({ activeFile: 'a.ts', tutorMode: true });
  expect(body.messages[2]).toMatchObject({ content: expect.stringMatching(/second.*src.*snapshot.*diff/s), attachments: [file] });
  await emit('done');
  expect(JSON.parse(String(chat.mock.calls[2][1].body)).messages.at(-1).content).toBe('third');
  await emit('done');
  expect(result.current.queue.items).toHaveLength(0);
});

it.each(['stop', 'error'])('pauses after %s until resumed', async mode => {
  const { result, chat, emit } = setup();
  await act(async () => {
    result.current.enqueueMessage('first');
    result.current.enqueueMessage('next');
  });
  if (mode === 'stop') await act(async () => result.current.stopExecution());
  else await emit('error');
  expect(result.current.queue.paused).toBe(true);
  expect(chat).toHaveBeenCalledTimes(1);
  await act(async () => result.current.resumeQueue());
  expect(chat).toHaveBeenCalledTimes(2);
  await emit('done');
});

it.each(['clear', 'load', 'workspace'])('drops pending messages on %s', async mode => {
  const { result, chat, rerender } = setup();
  await act(async () => {
    result.current.enqueueMessage('first');
    result.current.enqueueMessage('old');
  });
  await act(async () => {
    if (mode === 'clear') result.current.clearMessages();
    else if (mode === 'load') result.current.loadConversation({ id: 'new', timestamp: 1, history: [], uiMessages: [] });
    else rerender('/new');
  });
  expect(result.current.queue.items).toHaveLength(0);
  expect(chat).toHaveBeenCalledTimes(1);
});
