import { ChildProcess, spawn } from 'child_process';
import type { ChatMessage } from '../../chatAttachments';
import { isValidId } from '../../conversationStore';
import { redactSecrets } from '../../redactSecrets';
import { recordClaudeCodeRateLimit, recordClaudeCodeRateLimitError } from '../quota';
import {
  extractToolResultPreview,
  type ClaudeUiBlock,
  type ClaudeUiMessage,
} from './transcript';
import { buildSanitizedClaudeEnv, resolveClaudeExecutable } from './binary';
import {
  CLAUDE_CODE_MODEL_ID,
  RUNTIME_CAPABILITIES,
  normalizeDelegationLevel,
  type SubagentDelegationLevel,
  type SubagentHandle,
  type SubagentRuntime,
  type SubagentRuntimeEvent,
  type SubagentSpawnParams,
  type SubagentTurnResult,
} from '../types';

const activeClaudeProcesses = new Set<ChildProcess>();

export function killAllClaudeCodeSubagents() {
  for (const child of activeClaudeProcesses) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  activeClaudeProcesses.clear();
}

let shutdownHooksRegistered = false;
function ensureShutdownHooks() {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  process.once('exit', killAllClaudeCodeSubagents);
  process.once('SIGTERM', () => { killAllClaudeCodeSubagents(); });
  process.once('SIGINT', () => { killAllClaudeCodeSubagents(); });
}

export interface ClaudeCodeRuntimeOptions {
  /** Override the `claude` binary path (useful for tests or custom installs). */
  executable?: string;
  /** Override the cache root for persisted Claude Code quota telemetry (useful for tests). */
  quotaCacheRoot?: string;
}

/**
 * Computes Claude Code `--disallowedTools` based on delegation level.
 * Nested subagent spawning (`Agent`, `Task`) is ALWAYS disabled so Claude Code
 * subagents cannot fork children beneath them.
 * Levels 1 and 2 also disallow direct local file edits (`Edit`, `Write`, `NotebookEdit`)
 * and git write commands (`Bash(git commit *)`, `Bash(git push *)`, `Bash(git add *)`)
 * to match local subagents losing `edit_file`, `write_file`, `git_commit`, and `git_sync`.
 */
export function computeClaudeCodeDisallowedTools(delegationLevel?: SubagentDelegationLevel): string[] {
  const level = normalizeDelegationLevel(delegationLevel);
  const disallowed = ['Agent', 'Task'];
  if (level === 1 || level === 2) {
    disallowed.push(
      'Edit',
      'Write',
      'NotebookEdit',
      'Bash(git commit *)',
      'Bash(git push *)',
      'Bash(git add *)',
    );
  }
  return disallowed;
}

export function buildClaudeCodeArgs(params: {
  sessionId?: string;
  summary: string;
  systemPrompt: string;
  delegationLevel?: SubagentDelegationLevel;
  /** Iodine's Claude model ID, passed to `--model` as is. Sent on every turn so resumes keep it. */
  model?: string;
}): string[] {
  const args: string[] = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
  ];

  const disallowed = computeClaudeCodeDisallowedTools(params.delegationLevel);
  if (disallowed.length > 0) {
    args.push('--disallowedTools', disallowed.join(','));
  }

  // Records from before model selection carry 'claude-code' and keep Claude Code's default.
  if (params.model && params.model !== CLAUDE_CODE_MODEL_ID && /^claude-[a-z0-9.-]+$/.test(params.model)) {
    args.push('--model', params.model);
  }

  if (params.sessionId && isValidId(params.sessionId)) {
    args.push('--resume', params.sessionId);
  } else {
    if (params.summary.trim()) {
      args.push('-n', params.summary.trim().slice(0, 120));
    }
    if (params.systemPrompt.trim()) {
      args.push('--append-system-prompt', params.systemPrompt);
    }
  }

  return args;
}

/**
 * Runs a subagent via headless Claude Code CLI (`claude -p --output-format stream-json --verbose`),
 * captures its persistent Claude Code session ID, streams thoughts/tools/text into Iodine's UI,
 * and resumes the same session via `--resume <sessionId>` on follow-up turns or resurrection.
 */
export class ClaudeCodeSubagentRuntime implements SubagentRuntime {
  readonly kind = CLAUDE_CODE_MODEL_ID;
  readonly capabilities = RUNTIME_CAPABILITIES['claude-code'];
  private readonly executableOverride?: string;
  private readonly quotaCacheRoot?: string;

  constructor(options: ClaudeCodeRuntimeOptions = {}) {
    this.executableOverride = options.executable;
    this.quotaCacheRoot = options.quotaCacheRoot;
  }

  async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
    ensureShutdownHooks();
    const executableOverride = this.executableOverride;
    const quotaCacheRoot = this.quotaCacheRoot;

    const listeners = new Set<(event: SubagentRuntimeEvent) => void>();
    let history: ChatMessage[] = Array.isArray(params.initialHistory) ? [...params.initialHistory] : [];
    let uiMessages: ClaudeUiMessage[] = Array.isArray(params.initialUiMessages)
      ? [...(params.initialUiMessages as ClaudeUiMessage[])]
      : [];
    let claudeSessionId: string | undefined = isValidId(params.claudeSessionId) ? params.claudeSessionId : undefined;
    let activeChild: ChildProcess | null = null;
    let aborted = false;
    let disposed = false;

    const emit = (event: SubagentRuntimeEvent) => {
      for (const listener of listeners) listener(event);
    };

    const emitSnapshot = () => {
      emit({
        type: 'state_snapshot',
        data: {
          history,
          uiMessages,
          ...(claudeSessionId ? { claudeSessionId } : {}),
        },
      });
    };

    const killChild = (child: ChildProcess | null) => {
      if (!child) return;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        if (activeClaudeProcesses.has(child)) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          activeClaudeProcesses.delete(child);
        }
      }, 500).unref();
    };

    const maybeRedact = (text: string): string => (params.redactSecrets ? redactSecrets(text) : text);

    const handle: SubagentHandle = {
      id: params.id,
      kind: 'claude-code',

      sendTurn(message: string): Promise<SubagentTurnResult> {
        if (disposed) {
          return Promise.resolve({
            text: '',
            error: 'Claude Code subagent was disposed.',
            history,
            uiMessages,
            ...(claudeSessionId ? { claudeSessionId } : {}),
          });
        }

        const executable = resolveClaudeExecutable(executableOverride);
        if (!executable) {
          return Promise.resolve({
            text: '',
            error: 'Claude Code CLI ("claude") is not installed or not on PATH. Open Settings → Assistant → Claude Code Setup to install and sign in.',
            history,
            uiMessages,
            ...(claudeSessionId ? { claudeSessionId } : {}),
          });
        }

        aborted = false;
        const userMsg: Extract<ClaudeUiMessage, { role: 'user' }> = {
          id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          role: 'user',
          content: message,
          timestamp: Date.now(),
        };
        const assistantMsg: Extract<ClaudeUiMessage, { role: 'assistant' }> = {
          id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          role: 'assistant',
          blocks: [],
          isStreaming: true,
          timestamp: Date.now(),
        };

        if (history.length > 0 && history[history.length - 1].role === 'user') {
          history = [...history, { role: 'assistant', content: '[Previous turn ended before a reply was produced.]' }];
        }
        history = [...history, { role: 'user', content: message }];
        uiMessages = [...uiMessages, userMsg, assistantMsg];
        emitSnapshot();

        const args = buildClaudeCodeArgs({
          sessionId: claudeSessionId,
          summary: params.summary,
          systemPrompt: params.systemPrompt,
          delegationLevel: params.delegationLevel,
          model: params.model,
        });

        return new Promise<SubagentTurnResult>(resolve => {
          let settled = false;
          let stdoutBuf = '';
          let stderrBuf = '';
          let lastSnapshotAt = 0;
          const capturedTextParts: string[] = [];
          let resultFallbackText = '';
          let resultError: string | undefined;
          const toolBlockById = new Map<string, Extract<ClaudeUiBlock, { type: 'tool' }>>();

          const maybeEmitSnapshot = (force = false) => {
            const now = Date.now();
            if (force || now - lastSnapshotAt >= 200) {
              lastSnapshotAt = now;
              emitSnapshot();
            }
          };

          const finish = (errMsg?: string) => {
            if (settled) return;
            settled = true;
            assistantMsg.isStreaming = false;
            for (const b of assistantMsg.blocks) {
              if (b.type === 'tool') b.pending = false;
            }

            const finalText = maybeRedact(
              capturedTextParts.join('\n\n').trim() || resultFallbackText.trim(),
            );

            if (aborted) {
              assistantMsg.blocks.push({ type: 'text', content: '_Subagent aborted._' });
              emitSnapshot();
              resolve({
                text: finalText,
                error: 'Subagent aborted',
                history,
                uiMessages,
                ...(claudeSessionId ? { claudeSessionId } : {}),
              });
              return;
            }

            if (errMsg) {
              assistantMsg.blocks.push({ type: 'text', content: `Error: ${errMsg}` });
              emitSnapshot();
              resolve({
                text: finalText,
                error: errMsg,
                history,
                uiMessages,
                ...(claudeSessionId ? { claudeSessionId } : {}),
              });
              return;
            }

            if (finalText && !assistantMsg.blocks.some(b => b.type === 'text' && b.content.trim().length > 0)) {
              assistantMsg.blocks.push({ type: 'text', content: finalText });
            }

            history = [...history, { role: 'assistant', content: finalText || '[Completed]' }];
            emitSnapshot();
            resolve({
              text: finalText,
              history,
              uiMessages,
              ...(claudeSessionId ? { claudeSessionId } : {}),
            });
          };

          const processJsonLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let evt: Record<string, unknown>;
            try {
              evt = JSON.parse(trimmed) as Record<string, unknown>;
            } catch {
              return;
            }

            if (typeof evt.session_id === 'string' && isValidId(evt.session_id) && evt.session_id !== claudeSessionId) {
              claudeSessionId = evt.session_id;
              maybeEmitSnapshot(true);
            }

            if (evt.type === 'rate_limit_event' || 'rate_limit_info' in evt || 'rate_limits' in evt || 'rateLimits' in evt) {
              recordClaudeCodeRateLimit(evt, quotaCacheRoot);
            }

            if (evt.type === 'assistant' && evt.message && typeof evt.message === 'object') {
              const content = (evt.message as Record<string, unknown>).content;
              if (Array.isArray(content)) {
                for (const item of content) {
                  if (!item || typeof item !== 'object') continue;
                  const block = item as Record<string, unknown>;
                  if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
                    const text = maybeRedact(block.thinking);
                    const last = assistantMsg.blocks[assistantMsg.blocks.length - 1];
                    if (last?.type === 'thought') last.content += `\n${text}`;
                    else assistantMsg.blocks.push({ type: 'thought', content: text });
                    emit({ type: 'thought_delta', data: { text } });
                    maybeEmitSnapshot(false);
                  } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
                    const text = maybeRedact(block.text);
                    capturedTextParts.push(text);
                    assistantMsg.blocks.push({ type: 'text', content: text });
                    emit({ type: 'text_delta', data: { text } });
                    maybeEmitSnapshot(true);
                  } else if (block.type === 'tool_use' && typeof block.name === 'string') {
                    const toolId = typeof block.id === 'string' ? block.id : `cc-tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                    if (toolBlockById.has(toolId)) continue;
                    const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
                      ? (block.input as Record<string, unknown>)
                      : {};
                    const tb: Extract<ClaudeUiBlock, { type: 'tool' }> = {
                      type: 'tool',
                      id: toolId,
                      name: block.name,
                      input,
                      pending: true,
                    };
                    toolBlockById.set(toolId, tb);
                    assistantMsg.blocks.push(tb);
                    emit({ type: 'tool_call', data: { id: toolId, name: block.name, input } });
                    maybeEmitSnapshot(true);
                  }
                }
              }
            } else if (evt.type === 'user' && evt.message && typeof evt.message === 'object') {
              const content = (evt.message as Record<string, unknown>).content;
              if (Array.isArray(content)) {
                for (const item of content) {
                  if (!item || typeof item !== 'object') continue;
                  const block = item as Record<string, unknown>;
                  if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
                    const tb = toolBlockById.get(block.tool_use_id);
                    const preview = maybeRedact(extractToolResultPreview(block.content));
                    if (tb) {
                      tb.result = preview;
                      tb.error = Boolean(block.is_error);
                      tb.pending = false;
                    }
                    emit({
                      type: 'tool_result',
                      data: { tool_use_id: block.tool_use_id, preview, error: Boolean(block.is_error) },
                    });
                    maybeEmitSnapshot(true);
                  }
                }
              }
            } else if (evt.type === 'result') {
              if (typeof evt.result === 'string' && evt.result.trim()) {
                resultFallbackText = evt.result;
              }
              if (evt.is_error === true) {
                const errors = Array.isArray(evt.errors)
                  ? evt.errors.filter((e): e is string => typeof e === 'string').join('; ')
                  : '';
                resultError = errors || (typeof evt.result === 'string' && evt.result.trim()) || 'Claude Code returned an error.';
                recordClaudeCodeRateLimitError(resultError, quotaCacheRoot);
              }
            }
          };

          let child: ChildProcess;
          try {
            child = spawn(executable, args, {
              cwd: params.workspacePath || process.cwd(),
              env: buildSanitizedClaudeEnv(),
              stdio: ['pipe', 'pipe', 'pipe'],
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            finish(`Failed to launch Claude Code CLI ("${executable}"): ${msg}`);
            return;
          }

          activeChild = child;
          activeClaudeProcesses.add(child);

          child.stdout?.on('data', chunk => {
            stdoutBuf += chunk.toString();
            const lines = stdoutBuf.split(/\r?\n/);
            stdoutBuf = lines.pop() ?? '';
            for (const line of lines) processJsonLine(line);
          });

          child.stderr?.on('data', chunk => {
            stderrBuf = (stderrBuf + chunk.toString()).slice(-4000);
          });

          child.once('error', err => {
            activeClaudeProcesses.delete(child);
            if (activeChild === child) activeChild = null;
            const code = (err as NodeJS.ErrnoException).code;
            const hint = code === 'ENOENT'
              ? `Claude Code CLI ("${executable}") was not found on PATH. Install Claude Code to use this runtime.`
              : `Failed to launch Claude Code CLI ("${executable}"): ${err.message}`;
            finish(hint);
          });

          child.once('close', (code, signal) => {
            activeClaudeProcesses.delete(child);
            if (activeChild === child) activeChild = null;
            if (stdoutBuf.trim()) {
              processJsonLine(stdoutBuf);
              stdoutBuf = '';
            }
            if (aborted) {
              finish();
            } else if (resultError) {
              finish(resultError);
            } else if (code !== 0) {
              const detail = stderrBuf.trim() || `exit code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`;
              recordClaudeCodeRateLimitError(detail, quotaCacheRoot);
              finish(`Claude Code exited with error: ${detail}`);
            } else {
              finish();
            }
          });

          // Swallow async EPIPE/broken-pipe errors if `claude` exits before draining a large prompt;
          // the `close` / `error` handlers above already report the failure cleanly.
          child.stdin?.on('error', () => { });
          try {
            child.stdin?.write(message);
            child.stdin?.end();
          } catch {
            // Process may have failed immediately; handled by error/close listeners.
          }
        });
      },

      abort() {
        aborted = true;
        killChild(activeChild);
      },

      dispose() {
        if (disposed) return;
        disposed = true;
        aborted = true;
        listeners.clear();
        killChild(activeChild);
        activeChild = null;
      },

      onEvent(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };

    return handle;
  }
}
