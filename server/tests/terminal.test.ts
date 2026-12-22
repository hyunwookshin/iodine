import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { createTerminalSessionController, type TerminalSpawnHandle } from '../src/terminal';

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

function makeFakePty(): TerminalSpawnHandle & { killed: boolean; killSignals: Array<string | undefined> } {
  const proc = {
    killed: false,
    killSignals: [] as Array<string | undefined>,
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill(signal?: string) {
      proc.killed = true;
      proc.killSignals.push(signal);
    },
  };
  return proc;
}

const fakeReq = { url: '/terminal' } as IncomingMessage;

describe('terminal WebSocket spawn retry lifecycle', () => {
  it('cancels retry and leaks zero PTYs or capacity when client disconnects during spawn retry delay', async () => {
    let attempts = 0;
    const spawned: ReturnType<typeof makeFakePty>[] = [];
    const controller = createTerminalSessionController({
      retryDelayMs: 60,
      maxTerminals: 2,
      spawnFn: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('EAGAIN');
        const p = makeFakePty();
        spawned.push(p);
        return p;
      },
    });

    const ws = new FakeWebSocket();
    controller.handleConnection(ws as any, fakeReq);

    expect(attempts).toBe(1);
    expect(controller.getPendingCount()).toBe(1);

    // Client disconnects mid-retry
    ws.close();
    await new Promise(r => setTimeout(r, 100));

    // Retry spawn must NOT have been attempted, and capacity is fully restored
    expect(attempts).toBe(1);
    expect(spawned).toHaveLength(0);
    expect(controller.getActiveCount()).toBe(0);
    expect(controller.getPendingCount()).toBe(0);

    // Subsequent connections succeed up to maxTerminals
    const ws2 = new FakeWebSocket();
    controller.handleConnection(ws2 as any, fakeReq);
    await new Promise(r => setTimeout(r, 10));
    expect(controller.getActiveCount()).toBe(1);
    ws2.close();
    expect(controller.getActiveCount()).toBe(0);
    expect(spawned[0].killed).toBe(true);
  });

  it('immediately kills a PTY if the socket transitions to CLOSED before attach', async () => {
    const fakePty = makeFakePty();
    const ws = new FakeWebSocket();
    const controller = createTerminalSessionController({
      retryDelayMs: 10,
      maxTerminals: 1,
      spawnFn: () => {
        // Simulate socket closing right as spawn returns
        ws.readyState = WebSocket.CLOSED;
        return fakePty;
      },
    });

    controller.handleConnection(ws as any, fakeReq);
    await new Promise(r => setTimeout(r, 20));

    expect(fakePty.killed).toBe(true);
    expect(fakePty.killSignals).toContain('SIGKILL');
    expect(controller.getActiveCount()).toBe(0);
    expect(controller.getPendingCount()).toBe(0);
  });
});

