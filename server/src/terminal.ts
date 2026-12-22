import type { Server, IncomingMessage } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import * as pty from 'node-pty';
import os from 'os';
import { existsSync } from 'fs';
import { rootPath } from './state';

// Track all active pty processes across instances so we can kill them on server shutdown.
// tsx watch kills the Node process on file changes, which orphans pty children
// and leaks fds. Registering SIGTERM/SIGINT handlers ensures they are cleaned up.
const allActivePtys = new Set<pty.IPty>();

function killAllPtys() {
  for (const p of allActivePtys) {
    try { p.kill('SIGKILL'); } catch { /* already gone */ }
  }
  allActivePtys.clear();
}

process.once('SIGTERM', () => { killAllPtys(); process.exit(0); });
process.once('SIGINT',  () => { killAllPtys(); process.exit(0); });
process.on('exit',     ()  => { killAllPtys(); });

const MAX_TERMINALS = 20;
const RETRY_DELAY_MS = 250;

export interface TerminalSpawnHandle {
  onData: (cb: (data: string) => void) => unknown;
  onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => unknown;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: (signal?: string) => void;
}

export interface TerminalSessionController {
  handleConnection: (ws: Pick<WebSocket, 'readyState' | 'send' | 'close' | 'on' | 'once'>, req: IncomingMessage) => void;
  getActiveCount: () => number;
  getPendingCount: () => number;
}

export interface TerminalControllerOptions {
  spawnFn?: (shell: string, args: string[], opts: pty.IPtyForkOptions) => TerminalSpawnHandle;
  retryDelayMs?: number;
  maxTerminals?: number;
}

/** Attempt to spawn a pty, retrying once after a short delay on failure unless cancelled. */
async function spawnWithRetry(
  shell: string,
  args: string[],
  opts: pty.IPtyForkOptions,
  spawnFn: (shell: string, args: string[], opts: pty.IPtyForkOptions) => TerminalSpawnHandle,
  retryDelayMs: number,
  isCancelled: () => boolean,
  onRegisterCancelSleep: (cancel: () => void) => void,
): Promise<TerminalSpawnHandle | null> {
  if (isCancelled()) return null;
  try {
    return spawnFn(shell, args, opts);
  } catch {
    if (isCancelled()) return null;
    // posix_spawnp can fail transiently (EAGAIN) — wait briefly and retry once.
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, retryDelayMs);
      onRegisterCancelSleep(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (isCancelled()) return null;
    return spawnFn(shell, args, opts);
  }
}

export function createTerminalSessionController(options: TerminalControllerOptions = {}): TerminalSessionController {
  const spawnFn = options.spawnFn ?? ((s, a, o) => pty.spawn(s, a, o));
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  const maxTerminals = options.maxTerminals ?? MAX_TERMINALS;

  const activePtys = new Set<TerminalSpawnHandle>();
  let pendingSpawns = 0;

  const handleConnection: TerminalSessionController['handleConnection'] = (ws, req) => {
    // Reserve capacity upfront (active + in-flight spawns) to prevent concurrent bursts from exceeding cap.
    if (activePtys.size + pendingSpawns >= maxTerminals) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'output',
          data: `\r\nToo many open terminals (max ${maxTerminals}). Close an existing tab and try again.\r\n`,
        }));
        ws.close();
      }
      return;
    }

    const url = new URL(req.url || '/terminal', 'http://localhost');
    const cwdParam = url.searchParams.get('cwd');
    const cmdParam = url.searchParams.get('cmd');

    // Prefer explicit cwd param; fall back to server's current workspace root or home.
    const cwdCandidates = [cwdParam, rootPath, os.homedir()].filter(Boolean) as string[];
    const cwd = cwdCandidates.find(c => existsSync(c)) ?? os.homedir();

    // Determine shell with fallback chain, Windows-aware.
    let shell = process.env.SHELL || '/bin/bash';
    let args: string[];
    if (process.platform === 'win32') {
      // None of the POSIX shells below exist on Windows; use the system shell.
      // Fall back to cmd.exe (not PowerShell) — the /d /s /c args below are cmd-only.
      shell = process.env.ComSpec || 'cmd.exe';
      args = cmdParam ? ['/d', '/s', '/c', cmdParam] : [];
    } else {
      if (!existsSync(shell)) {
        const shellOptions = ['/bin/zsh', '/bin/bash', '/bin/sh'];
        shell = shellOptions.find(sh => existsSync(sh)) || '/bin/bash';
      }
      args = cmdParam ? ['-c', cmdParam] : [];
    }

    let closed = ws.readyState !== WebSocket.OPEN;
    let spawnedPty: TerminalSpawnHandle | null = null;
    let cancelSleep: (() => void) | null = null;

    const cleanupPty = (proc: TerminalSpawnHandle | null) => {
      if (!proc) return;
      activePtys.delete(proc);
      allActivePtys.delete(proc as pty.IPty);
      try { proc.kill(); } catch { /* already exited */ }
    };

    // Register close listener BEFORE spawning so disconnects during retry abort immediately
    // and can never leak a PTY process or permanently consume terminal capacity.
    ws.once('close', () => {
      closed = true;
      cancelSleep?.();
      cancelSleep = null;
      cleanupPty(spawnedPty);
      spawnedPty = null;
    });

    if (closed) return;

    pendingSpawns += 1;

    // Spawn asynchronously so we can retry on transient failures.
    spawnWithRetry(
      shell,
      args,
      {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd,
        env: process.env as Record<string, string>,
      },
      spawnFn,
      retryDelayMs,
      () => closed || ws.readyState !== WebSocket.OPEN,
      cancel => { cancelSleep = cancel; },
    ).then(ptyProc => {
      pendingSpawns = Math.max(0, pendingSpawns - 1);
      cancelSleep = null;

      if (!ptyProc) return;

      // Client disconnected while spawn was completing — kill immediately and release slot.
      if (closed || ws.readyState !== WebSocket.OPEN) {
        try { ptyProc.kill('SIGKILL'); } catch { /* already exited */ }
        return;
      }

      spawnedPty = ptyProc;
      activePtys.add(ptyProc);
      allActivePtys.add(ptyProc as pty.IPty);

      ptyProc.onData((data) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'output', data }));
        }
      });

      ptyProc.onExit(({ exitCode }) => {
        activePtys.delete(ptyProc);
        allActivePtys.delete(ptyProc as pty.IPty);
        if (spawnedPty === ptyProc) spawnedPty = null;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'exit', code: exitCode }));
          ws.close();
        }
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as { type: string; data?: string; cols?: number; rows?: number };
          if (msg.type === 'input' && typeof msg.data === 'string') {
            ptyProc.write(msg.data);
          } else if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
            ptyProc.resize(msg.cols, msg.rows);
          }
        } catch {
          // ignore malformed messages
        }
      });
    }).catch(err => {
      pendingSpawns = Math.max(0, pendingSpawns - 1);
      cancelSleep = null;
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('Terminal spawn error:', errorMsg);
      if (!closed && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'output',
          data: `\r\nFailed to start terminal: ${errorMsg}\r\nShell: ${shell}\r\nCwd: ${cwd}\r\n`,
        }));
        ws.close();
      }
    });
  };

  return {
    handleConnection,
    getActiveCount: () => activePtys.size,
    getPendingCount: () => pendingSpawns,
  };
}

export function setupTerminalWebSocket(server: Server): void {
  const wss = new WebSocketServer({ noServer: true });
  const controller = createTerminalSessionController();

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname !== '/terminal') return; // other paths handled by their own upgrade listeners
    wss.handleUpgrade(req, socket as never, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    controller.handleConnection(ws, req);
  });
}
