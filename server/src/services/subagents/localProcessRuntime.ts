import { ChildProcess, fork } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  RUNTIME_CAPABILITIES,
  type SubagentHandle,
  type SubagentRuntime,
  type SubagentRuntimeEvent,
  type SubagentSpawnParams,
  type SubagentTurnResult,
} from './types';
import type { ParentToWorkerMessage, WorkerToParentMessage } from './subagentWorker';

const activeWorkers = new Set<ChildProcess>();

export function killAllSubagentWorkers() {
  for (const child of activeWorkers) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  activeWorkers.clear();
}

let shutdownHooksRegistered = false;
function ensureShutdownHooks() {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  process.once('exit', killAllSubagentWorkers);
  process.once('SIGTERM', () => { killAllSubagentWorkers(); });
  process.once('SIGINT', () => { killAllSubagentWorkers(); });
}

function resolveWorkerScript(): { scriptPath: string; execArgv: string[] } {
  const isTs = __filename.endsWith('.ts');
  const candidate = path.join(__dirname, isTs ? 'subagentWorker.ts' : 'subagentWorker.js');
  const scriptPath = fs.existsSync(candidate) ? candidate : path.join(__dirname, 'subagentWorker.js');

  if (scriptPath.endsWith('.ts')) {
    const hasTsx = process.execArgv.some(arg => arg.includes('tsx'));
    if (hasTsx) {
      return { scriptPath, execArgv: [...process.execArgv] };
    }
    try {
      const tsxCjs = require.resolve('tsx/cjs');
      return { scriptPath, execArgv: ['--require', tsxCjs] };
    } catch {
      return { scriptPath, execArgv: [...process.execArgv] };
    }
  }

  return { scriptPath, execArgv: [] };
}

export class LocalProcessSubagentRuntime implements SubagentRuntime {
  readonly kind = 'local' as const;
  readonly capabilities = RUNTIME_CAPABILITIES.local;

  async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
    ensureShutdownHooks();
    const { scriptPath, execArgv } = resolveWorkerScript();

    const child = fork(scriptPath, [], {
      cwd: params.workspacePath || process.cwd(),
      env: { ...process.env },
      execArgv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.add(child);

    const listeners = new Set<(event: SubagentRuntimeEvent) => void>();
    const pendingTurns = new Map<string, { resolve: (res: SubagentTurnResult) => void; reject: (err: Error) => void }>();
    let disposed = false;
    let turnCounter = 0;

    let stderrBuf = '';
    child.stderr?.on('data', chunk => {
      stderrBuf = (stderrBuf + chunk.toString()).slice(-4000);
    });

    const failPendingTurns = (reason: string) => {
      for (const [turnId, pending] of pendingTurns.entries()) {
        pendingTurns.delete(turnId);
        pending.resolve({
          text: '',
          error: reason,
          history: params.initialHistory ?? [],
          uiMessages: params.initialUiMessages ?? [],
        });
      }
    };

    const readyPromise = new Promise<void>((resolve, reject) => {
      const readyTimeout = setTimeout(() => {
        reject(new Error(`Subagent worker timed out starting (${stderrBuf.trim() || 'no stderr'})`));
      }, 15_000);

      const onInitMessage = (msg: WorkerToParentMessage) => {
        if (msg?.type === 'ready') {
          clearTimeout(readyTimeout);
          child.off('message', onInitMessage);
          resolve();
        }
      };
      child.on('message', onInitMessage);
      child.once('error', err => {
        clearTimeout(readyTimeout);
        reject(err);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(readyTimeout);
        reject(new Error(`Subagent worker exited before ready (code=${code}, signal=${signal}): ${stderrBuf.trim()}`));
      });
    });

    child.on('message', (msg: WorkerToParentMessage) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'event') {
        const evt: SubagentRuntimeEvent = { type: msg.event, data: msg.data };
        for (const listener of listeners) listener(evt);
      } else if (msg.type === 'rpc') {
        void params.onRpc(msg.toolName, msg.input, msg.toolCallId)
          .catch(err => ({
            content: err instanceof Error ? err.message : String(err),
            preview: err instanceof Error ? err.message : String(err),
            error: true,
          }))
          .then(result => {
            if (!disposed && child.connected) {
              const reply: ParentToWorkerMessage = { type: 'rpc_result', rpcId: msg.rpcId, result };
              child.send(reply);
            }
          });
      } else if (msg.type === 'turn_complete') {
        const pending = pendingTurns.get(msg.turnId);
        if (pending) {
          pendingTurns.delete(msg.turnId);
          pending.resolve({
            text: msg.text,
            error: msg.error,
            history: msg.history,
            uiMessages: msg.uiMessages,
          });
        }
      }
    });

    child.on('exit', (code, signal) => {
      activeWorkers.delete(child);
      if (pendingTurns.size > 0) {
        failPendingTurns(`Subagent process exited unexpectedly (code=${code}, signal=${signal})${stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ''}`);
      }
    });

    const initMsg: ParentToWorkerMessage = {
      type: 'init',
      id: params.id,
      parentId: params.parentId,
      rootId: params.rootId,
      depth: params.depth,
      summary: params.summary,
      workspacePath: params.workspacePath,
      provider: params.provider === 'anthropic' || params.provider === 'openai' || params.provider === 'google' || params.provider === 'scripted'
        ? params.provider
        : 'google',
      model: params.model,
      systemPrompt: params.systemPrompt,
      allowedTools: params.allowedTools,
      redactSecrets: params.redactSecrets,
      initialHistory: params.initialHistory,
      initialUiMessages: params.initialUiMessages,
    };
    child.send(initMsg);
    await readyPromise;

    const handle: SubagentHandle = {
      id: params.id,
      kind: 'local',
      sendTurn(message: string): Promise<SubagentTurnResult> {
        if (disposed || !child.connected) {
          return Promise.resolve({
            text: '',
            error: 'Subagent process is no longer running.',
            history: params.initialHistory ?? [],
            uiMessages: params.initialUiMessages ?? [],
          });
        }
        const turnId = `turn-${++turnCounter}-${Date.now()}`;
        return new Promise<SubagentTurnResult>((resolve, reject) => {
          pendingTurns.set(turnId, { resolve, reject });
          const turnMsg: ParentToWorkerMessage = { type: 'turn', turnId, message };
          child.send(turnMsg);
        });
      },
      abort() {
        if (child.connected) {
          try { child.send({ type: 'abort' } satisfies ParentToWorkerMessage); } catch { /* ignore */ }
        }
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        listeners.clear();
        if (child.connected) {
          try { child.send({ type: 'shutdown' } satisfies ParentToWorkerMessage); } catch { /* ignore */ }
        }
        setTimeout(() => {
          if (activeWorkers.has(child)) {
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
            activeWorkers.delete(child);
          }
        }, 500).unref();
      },
      onEvent(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };

    return handle;
  }
}
