// @vitest-environment happy-dom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLiveMeeting } from '../src/hooks/useLiveMeeting';

const mockFiles = vi.hoisted(() => ({
  fetchFileContent: vi.fn(),
  fetchFileWithPath: vi.fn(),
  fetchFileTree: vi.fn(),
  fetchFileDiff: vi.fn(),
}));

vi.mock('../src/api/files', () => mockFiles);

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  binaryType = 'blob';
  sent: string[] = [];
  closed = false;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.onclose?.();
  }

  emitJson(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function setupAudioMocks() {
  const trackStop = vi.fn();
  const processor = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    onaudioprocess: null as ((e: {
      inputBuffer: { getChannelData: () => Float32Array };
      outputBuffer: { getChannelData: () => Float32Array };
    }) => void) | null,
  };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const analyser = { fftSize: 0, connect: vi.fn() };
  const audioCtx = {
    sampleRate: 16000,
    destination: {},
    createAnalyser: vi.fn(() => ({ ...analyser })),
    createMediaStreamSource: vi.fn(() => source),
    createScriptProcessor: vi.fn(() => processor),
    close: vi.fn().mockResolvedValue(undefined),
  };

  vi.stubGlobal('AudioContext', vi.fn(() => audioCtx));
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: trackStop }] }),
    },
  });

  return { trackStop, processor, source, audioCtx };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
  mockFiles.fetchFileContent.mockReset();
  mockFiles.fetchFileWithPath.mockReset();
  mockFiles.fetchFileTree.mockReset().mockResolvedValue({ name: 'root', path: '/ws', type: 'directory', children: [] });
  mockFiles.fetchFileDiff.mockReset().mockResolvedValue({ hunks: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useLiveMeeting access guardrails & lifecycle', () => {
  it('blocks read_file and open_file for paths matching .NO_AGENT_ACCESS globs', async () => {
    setupAudioMocks();
    const navigateToFile = vi.fn();
    mockFiles.fetchFileContent.mockImplementation(async (path: string) => {
      if (path === '.NO_AGENT_ACCESS') return '# secrets\n.env\nsecrets/**\nkeys/?.pem\n';
      return 'public content';
    });

    const { result } = renderHook(() => useLiveMeeting('google', undefined, navigateToFile));
    await act(async () => { await result.current.start(); });

    const ws = FakeWebSocket.instances[0];
    act(() => { ws.emitJson({ type: 'relay-ready' }); });

    // Send restricted + allowed tool calls
    act(() => {
      ws.emitJson({
        toolCall: {
          functionCalls: [
            { id: 'c1', name: 'read_file', args: { path: '/.env' } },
            { id: 'c2', name: 'open_file', args: { path: 'secrets\\prod\\token.txt', line: 10 } },
            { id: 'c3', name: 'read_file', args: { path: 'keys/a.pem' } },
            { id: 'c4', name: 'read_file', args: { path: 'src/index.ts' } },
          ],
        },
      });
    });

    await waitFor(() => expect(ws.sent.some(s => s.includes('"toolResponse"'))).toBe(true));
    const toolMsg = JSON.parse(ws.sent.find(s => s.includes('"toolResponse"'))!);
    const responses = toolMsg.toolResponse.functionResponses;

    expect(responses[0].response.error).toContain('.NO_AGENT_ACCESS');
    expect(responses[1].response.error).toContain('.NO_AGENT_ACCESS');
    expect(responses[2].response.error).toContain('.NO_AGENT_ACCESS');
    expect(responses[3].response.output).toContain('public content');
    expect(mockFiles.fetchFileWithPath).not.toHaveBeenCalled();
    expect(navigateToFile).not.toHaveBeenCalled();
  });

  it('enforces line > 1 for open_file and whiteboard instruction ordering', async () => {
    setupAudioMocks();
    const navigateToFile = vi.fn();
    const appendWhiteboard = vi.fn();
    const clearWhiteboard = vi.fn();
    let board = '';

    mockFiles.fetchFileContent.mockRejectedValue(new Error('No .NO_AGENT_ACCESS'));
    mockFiles.fetchFileWithPath.mockResolvedValue({
      path: '/ws/src/app.ts',
      content: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n'),
    });

    const { result } = renderHook(() =>
      useLiveMeeting('google', undefined, navigateToFile, undefined, undefined, () => board, appendWhiteboard, clearWhiteboard),
    );
    await act(async () => { await result.current.start(); });
    const ws = FakeWebSocket.instances[0];
    act(() => { ws.emitJson({ type: 'relay-ready' }); });

    // write_whiteboard before get_whiteboard_instructions fails, and open_file at line 1 fails
    act(() => {
      ws.emitJson({
        toolCall: {
          functionCalls: [
            { id: 'w1', name: 'write_whiteboard', args: { text: '[A] -> [B]' } },
            { id: 'o1', name: 'open_file', args: { path: 'src/app.ts', line: 1 } },
          ],
        },
      });
    });

    await waitFor(() => expect(ws.sent.some(s => s.includes('"w1"'))).toBe(true));
    const firstBatch = JSON.parse(ws.sent.find(s => s.includes('"w1"'))!).toolResponse.functionResponses;
    expect(firstBatch[0].response.error).toContain('get_whiteboard_instructions()');
    expect(firstBatch[1].response.error).toContain('Line number required');
    expect(navigateToFile).not.toHaveBeenCalled();

    // Now fetch instructions, write whiteboard, and open_file at line 12
    ws.sent = [];
    act(() => {
      ws.emitJson({
        toolCall: {
          functionCalls: [
            { id: 'wi', name: 'get_whiteboard_instructions', args: {} },
            { id: 'w2', name: 'write_whiteboard', args: { text: '[Client] -> [Relay]' } },
            { id: 'o2', name: 'open_file', args: { path: 'src/app.ts', line: 12 } },
          ],
        },
      });
    });

    await waitFor(() => expect(ws.sent.some(s => s.includes('"o2"'))).toBe(true));
    const secondBatch = JSON.parse(ws.sent.find(s => s.includes('"o2"'))!).toolResponse.functionResponses;
    expect(secondBatch[1].response.output).toBe('Written to whiteboard.');
    expect(secondBatch[2].response.output).toContain('Opened at line 12.');
    expect(appendWhiteboard).toHaveBeenCalledWith('[Client] -> [Relay]');
    expect(navigateToFile).toHaveBeenCalledWith('/ws/src/app.ts', 12);
  });

  it('mutes outgoing mic PCM frames, tears down resources on stop(), and formats transcript', async () => {
    const { trackStop, processor, source, audioCtx } = setupAudioMocks();
    const onTranscriptReady = vi.fn();

    const { result } = renderHook(() =>
      useLiveMeeting('google', onTranscriptReady, undefined, undefined, undefined, () => '[Node]'),
    );
    await act(async () => { await result.current.start(); });
    expect(result.current.isActive).toBe(true);

    const ws = FakeWebSocket.instances[0];
    act(() => {
      ws.emitJson({ type: 'relay-ready' });
      ws.emitJson({ setupComplete: {} });
    });
    ws.sent = [];

    const audioEvent = {
      inputBuffer: { getChannelData: () => new Float32Array([0.25, -0.25]) },
      outputBuffer: { getChannelData: () => new Float32Array(2) },
    };

    // Unmuted sends audio frame
    processor.onaudioprocess?.(audioEvent);
    expect(ws.sent.some(s => s.includes('"realtimeInput"'))).toBe(true);

    // Muted suppresses audio frame
    ws.sent = [];
    act(() => result.current.toggleMute());
    expect(result.current.isMuted).toBe(true);
    processor.onaudioprocess?.(audioEvent);
    expect(ws.sent).toEqual([]);

    // Accumulate transcript turn and stop
    act(() => {
      ws.emitJson({ serverContent: { inputTranscription: { text: 'Hello ' } } });
      ws.emitJson({ serverContent: { outputTranscription: { text: 'Hi there' }, turnComplete: true } });
    });

    act(() => result.current.stop());
    expect(result.current.isActive).toBe(false);
    expect(ws.closed).toBe(true);
    expect(processor.disconnect).toHaveBeenCalled();
    expect(source.disconnect).toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
    expect(audioCtx.close).toHaveBeenCalled();
    expect(onTranscriptReady).toHaveBeenCalledWith(
      '**You:** Hello\n\n**Assistant:** Hi there\n\n---\n**Whiteboard:**\n```\n[Node]\n```',
    );
  });
});
