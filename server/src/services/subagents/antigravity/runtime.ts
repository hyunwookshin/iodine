import { ChildProcess, spawn } from 'child_process';
import type { ChatMessage } from '../../chatAttachments';
import { isValidId } from '../../conversationStore';
import { redactSecrets } from '../../redactSecrets';
import {
  ANTIGRAVITY_MODEL_ID,
  RUNTIME_CAPABILITIES,
  normalizeDelegationLevel,
  type SubagentDelegationLevel,
  type SubagentHandle,
  type SubagentRuntime,
  type SubagentRuntimeEvent,
  type SubagentSpawnParams,
  type SubagentTurnResult,
} from '../types';
import { buildSanitizedAgyEnv, listAgyModels, matchAgyModelId, resolveAgyExecutable } from './binary';
import { extractAgyPreview, type AgyUiBlock, type AgyUiMessage } from './transcript';

const activeAgyProcesses = new Set<ChildProcess>();

export function killAllAntigravitySubagents() {
  for (const child of activeAgyProcesses) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  activeAgyProcesses.clear();
}

let shutdownHooksRegistered = false;
function ensureShutdownHooks() {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  process.once('exit', killAllAntigravitySubagents);
  process.once('SIGTERM', () => { killAllAntigravitySubagents(); });
  process.once('SIGINT', () => { killAllAntigravitySubagents(); });
}

export interface AntigravityRuntimeOptions {
  /** Override the `agy` binary path (useful for tests or custom installs). */
  executable?: string;
}

const MAX_INLINE_PROMPT_BYTES = 16 * 1024;

const FORBIDDEN_NESTED_SUBAGENT_TOOLS = new Set<string>([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'browser_subagent',
]);

/**
 * Builds session-scoped `--settings` permission deny rules for headless `agy` using
 * Antigravity's supported permission categories (`write_file`, `command`).
 * - Levels 1 & 2 deny file writes/edits (`write_file(*)`, which covers both `write_file`
 *   and `edit_file`) and git write commands (`command(git commit)`, `command(git push)`,
 *   `command(git add)`).
 * - Level 1 additionally denies destructive file commands (`command(rm)`, `command(mv)`).
 * - Nested subagent spawning is enforced in the stream listener (aborting immediately on
 *   any `step_type: "subagent"` or nested subagent tool event), since Antigravity's deny
 *   categories do not include subagent tools.
 */
export function buildAntigravitySessionSettings(delegationLevel?: SubagentDelegationLevel): {
  permissions: { deny: string[] };
} | null {
  const level = normalizeDelegationLevel(delegationLevel);
  const deny: string[] = [];
  if (level === 1 || level === 2) {
    deny.push(
      'write_file(*)',
      'command(git commit)',
      'command(git push)',
      'command(git add)',
    );
  }
  if (level === 1) {
    deny.push('command(rm)', 'command(mv)');
  }
  return deny.length > 0 ? { permissions: { deny } } : null;
}

export function buildAntigravityArgs(params: {
  conversationId?: string;
  prompt: string;
  delegationLevel?: SubagentDelegationLevel;
  /** agy's model ID (already mapped from Iodine's Gemini ID). Sent on every turn so resumes keep it. */
  agyModel?: string;
}): { args: string[]; stdinPayload: string | null } {
  const level = normalizeDelegationLevel(params.delegationLevel);
  const sessionSettings = buildAntigravitySessionSettings(level);
  const args: string[] = [
    '--output-format', 'stream-json',
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
  ];

  if (sessionSettings) {
    args.push('--settings', JSON.stringify(sessionSettings));
  }

  if (level === 1) {
    args.push('--sandbox');
  }

  if (params.agyModel) {
    args.push('--model', params.agyModel);
  }

  if (params.conversationId && isValidId(params.conversationId)) {
    args.push('--conversation', params.conversationId);
  }

  if (Buffer.byteLength(params.prompt, 'utf-8') <= MAX_INLINE_PROMPT_BYTES) {
    args.push('-p', params.prompt);
    return { args, stdinPayload: null };
  }

  // Pipe large prompts over stdin to stay well below OS argv limits.
  args.push('-p', 'Follow the instructions provided on standard input.');
  return { args, stdinPayload: params.prompt };
}

function redactInputObject(value: unknown, enabled: boolean): unknown {
  if (!enabled) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(item => redactInputObject(item, true));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactInputObject(v, true);
    }
    return out;
  }
  return value;
}

/**
 * Runs a subagent via headless Antigravity CLI (`agy -p ... --output-format stream-json`),
 * captures its `conversation_id`, streams thoughts/tools/text into Iodine's UI,
 * and resumes the same session via `--conversation <id>` on follow-up turns or resurrection.
 * Strips `GEMINI_API_KEY` / `GOOGLE_API_KEY` so your signed-in Antigravity account quota is used.
 */
export class AntigravitySubagentRuntime implements SubagentRuntime {
  readonly kind = ANTIGRAVITY_MODEL_ID;
  readonly capabilities = RUNTIME_CAPABILITIES.antigravity;
  private readonly executableOverride?: string;

  constructor(options: AntigravityRuntimeOptions = {}) {
    this.executableOverride = options.executable;
  }

  async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
    ensureShutdownHooks();
    const executableOverride = this.executableOverride;

    const listeners = new Set<(event: SubagentRuntimeEvent) => void>();
    let history: ChatMessage[] = Array.isArray(params.initialHistory) ? [...params.initialHistory] : [];
    let uiMessages: AgyUiMessage[] = Array.isArray(params.initialUiMessages)
      ? [...(params.initialUiMessages as AgyUiMessage[])]
      : [];
    let antigravityConversationId: string | undefined = isValidId(params.antigravityConversationId)
      ? params.antigravityConversationId
      : undefined;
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
          ...(antigravityConversationId ? { antigravityConversationId } : {}),
        },
      });
    };

    const killChild = (child: ChildProcess | null) => {
      if (!child) return;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        if (activeAgyProcesses.has(child)) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          activeAgyProcesses.delete(child);
        }
      }, 500).unref();
    };

    const maybeRedact = (text: string): string => (params.redactSecrets ? redactSecrets(text) : text);

    const handle: SubagentHandle = {
      id: params.id,
      kind: 'antigravity',

      async sendTurn(message: string): Promise<SubagentTurnResult> {
        if (disposed) {
          return Promise.resolve({
            text: '',
            error: 'Antigravity CLI subagent was disposed.',
            history,
            uiMessages,
            ...(antigravityConversationId ? { antigravityConversationId } : {}),
          });
        }

        const executable = resolveAgyExecutable(executableOverride);
        if (!executable) {
          return Promise.resolve({
            text: '',
            error: 'Antigravity CLI ("agy") is not installed or not on PATH. Open Settings → Assistant → Antigravity CLI Setup to install and sign in.',
            history,
            uiMessages,
            ...(antigravityConversationId ? { antigravityConversationId } : {}),
          });
        }

        aborted = false;

        // Map Iodine's Gemini model ID (chosen from the approved pool) to agy's model ID.
        // Records from before model selection carry 'antigravity' and keep agy's default.
        let agyModel: string | undefined;
        if (params.model.startsWith('gemini-')) {
          const failTurn = (error: string): SubagentTurnResult => ({
            text: '',
            error,
            history,
            uiMessages,
            ...(antigravityConversationId ? { antigravityConversationId } : {}),
          });
          let agyIds: string[];
          try {
            agyIds = await listAgyModels(executable);
          } catch (err) {
            return failTurn(`Could not list Antigravity CLI models to run ${params.model}: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (disposed) return failTurn('Antigravity CLI subagent was disposed.');
          if (aborted) return failTurn('Subagent aborted');
          const matched = matchAgyModelId(params.model, agyIds);
          if (!matched) {
            return failTurn(`Antigravity CLI has no model matching ${params.model}. Available: ${agyIds.filter(id => id.startsWith('gemini-')).join(', ')}`);
          }
          agyModel = matched;
        }

        const userMsg: Extract<AgyUiMessage, { role: 'user' }> = {
          id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          role: 'user',
          content: message,
          timestamp: Date.now(),
        };
        const assistantMsg: Extract<AgyUiMessage, { role: 'assistant' }> = {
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

        const effectivePrompt = !antigravityConversationId && params.systemPrompt.trim()
          ? `<subagent_instructions>\n${params.systemPrompt.trim()}\n</subagent_instructions>\n\n${message}`
          : message;

        const { args, stdinPayload } = buildAntigravityArgs({
          conversationId: antigravityConversationId,
          prompt: effectivePrompt,
          delegationLevel: params.delegationLevel,
          agyModel,
        });

        return new Promise<SubagentTurnResult>(resolve => {
          let settled = false;
          let stdoutBuf = '';
          let stderrBuf = '';
          let lastSnapshotAt = 0;
          let streamedText = '';
          let resultFallbackText = '';
          let resultError: string | undefined;
          const plainStdoutLines: string[] = [];
          const toolById = new Map<string, Extract<AgyUiBlock, { type: 'tool' }>>();

          const maybeEmitSnapshot = (force = false) => {
            const now = Date.now();
            if (force || now - lastSnapshotAt >= 200) {
              lastSnapshotAt = now;
              emitSnapshot();
            }
          };

          const captureConversationId = (candidate: unknown) => {
            if (typeof candidate === 'string' && isValidId(candidate) && candidate !== antigravityConversationId) {
              antigravityConversationId = candidate;
              maybeEmitSnapshot(true);
            }
          };

          const appendText = (raw: string) => {
            const text = maybeRedact(raw);
            if (!text) return;
            streamedText += text;
            const last = assistantMsg.blocks[assistantMsg.blocks.length - 1];
            if (last?.type === 'text') last.content += text;
            else assistantMsg.blocks.push({ type: 'text', content: text });
            emit({ type: 'text_delta', data: { text } });
            maybeEmitSnapshot(false);
          };

          const appendThought = (raw: string) => {
            const text = maybeRedact(raw);
            if (!text) return;
            const last = assistantMsg.blocks[assistantMsg.blocks.length - 1];
            if (last?.type === 'thought') last.content += text;
            else assistantMsg.blocks.push({ type: 'thought', content: text });
            emit({ type: 'thought_delta', data: { text } });
            maybeEmitSnapshot(false);
          };

          const recordToolCall = (id: string, name: string, rawInput: unknown) => {
            const inputObj = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
              ? (redactInputObject(rawInput, params.redactSecrets) as Record<string, unknown>)
              : {};
            const existing = toolById.get(id);
            if (existing) {
              if (Object.keys(inputObj).length > 0 && Object.keys(existing.input).length === 0) {
                existing.input = inputObj;
                maybeEmitSnapshot(true);
              }
              return;
            }
            const tb: Extract<AgyUiBlock, { type: 'tool' }> = {
              type: 'tool',
              id,
              name,
              input: inputObj,
              pending: true,
            };
            toolById.set(id, tb);
            assistantMsg.blocks.push(tb);
            emit({ type: 'tool_call', data: { id, name, input: inputObj } });
            maybeEmitSnapshot(true);
          };

          const recordToolResult = (id: string, rawOutput: unknown, isError: boolean) => {
            const preview = maybeRedact(extractAgyPreview(rawOutput));
            const tb = toolById.get(id);
            if (tb) {
              tb.result = preview;
              tb.error = isError;
              tb.pending = false;
            }
            emit({ type: 'tool_result', data: { tool_use_id: id, preview, error: isError } });
            maybeEmitSnapshot(true);
          };

          const finish = (errMsg?: string) => {
            if (settled) return;
            settled = true;
            assistantMsg.isStreaming = false;
            for (const b of assistantMsg.blocks) {
              if (b.type === 'tool') b.pending = false;
            }

            const finalText = maybeRedact(
              streamedText.trim() || resultFallbackText.trim() || plainStdoutLines.join('\n').trim(),
            );

            if (aborted) {
              assistantMsg.blocks.push({ type: 'text', content: '_Subagent aborted._' });
              emitSnapshot();
              resolve({
                text: finalText,
                error: 'Subagent aborted',
                history,
                uiMessages,
                ...(antigravityConversationId ? { antigravityConversationId } : {}),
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
                ...(antigravityConversationId ? { antigravityConversationId } : {}),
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
              ...(antigravityConversationId ? { antigravityConversationId } : {}),
            });
          };

          const processLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let evt: Record<string, unknown>;
            try {
              evt = JSON.parse(trimmed) as Record<string, unknown>;
            } catch {
              plainStdoutLines.push(trimmed);
              return;
            }

            captureConversationId(evt.conversation_id);
            const kind = typeof evt.event === 'string'
              ? evt.event
              : typeof evt.type === 'string'
                ? evt.type
                : '';

            if (kind === 'init' || kind === 'system') {
              captureConversationId(evt.conversation_id ?? evt.session_id);
              return;
            }

            if (kind === 'step_update' && evt.step_update && typeof evt.step_update === 'object') {
              const step = evt.step_update as Record<string, unknown>;
              captureConversationId(step.conversation_id);
              const stepType = String(step.step_type ?? step.type ?? '').toUpperCase();
              const stepState = String(step.state ?? step.status ?? '').toUpperCase();
              const rawToolName = typeof step.tool_name === 'string'
                ? step.tool_name.trim()
                : typeof step.name === 'string'
                  ? step.name.trim()
                  : '';

              // Enforce "no nested forks" in runtime: Antigravity's --settings deny categories
              // do not block subagent tools, so kill the process immediately on any subagent step.
              if (stepType === 'SUBAGENT' || FORBIDDEN_NESTED_SUBAGENT_TOOLS.has(rawToolName)) {
                const detail = rawToolName ? ` (${rawToolName})` : '';
                resultError = `Antigravity subagent attempted to fork a nested subagent${detail}, which is not permitted. Terminated immediately.`;
                killChild(activeChild);
                finish(resultError);
                return;
              }

              // Real Antigravity CLI tool steps:
              // { step_type: "tool", step_index: N, tool_name: "...", tool_info: { parameters, output }, state: "ACTIVE" | "DONE" }
              if (stepType === 'TOOL' || typeof step.tool_name === 'string') {
                const toolId = typeof step.tool_call_id === 'string'
                  ? step.tool_call_id
                  : typeof step.step_index === 'number'
                    ? `step-${step.step_index}`
                    : `agy-t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                const toolName = typeof step.tool_name === 'string' && step.tool_name.trim()
                  ? step.tool_name.trim()
                  : typeof step.name === 'string' && step.name.trim()
                    ? step.name.trim()
                    : 'tool';
                const toolInfo = step.tool_info && typeof step.tool_info === 'object'
                  ? (step.tool_info as Record<string, unknown>)
                  : {};
                recordToolCall(toolId, toolName, toolInfo.parameters ?? toolInfo.args ?? toolInfo.input ?? {});

                const isDone = stepState === 'DONE' || stepState === 'COMPLETED' || stepState === 'ERROR' || stepState === 'FAILED';
                if (isDone || toolInfo.output !== undefined || toolInfo.error !== undefined) {
                  const isErr = stepState === 'ERROR' || stepState === 'FAILED' || Boolean(toolInfo.error || step.error);
                  const out = toolInfo.output ?? toolInfo.result ?? toolInfo.error ?? step.error ?? '';
                  recordToolResult(toolId, out, isErr);
                }
                return;
              }

              if (typeof step.thought_delta === 'string') {
                appendThought(step.thought_delta);
              } else if (typeof step.thinking === 'string') {
                appendThought(step.thinking);
              } else if ((stepType === 'THINKING' || stepType === 'THOUGHT') && typeof step.content === 'string') {
                appendThought(step.content);
              }

              if (typeof step.text_delta === 'string') {
                appendText(step.text_delta);
              } else if ((stepType === 'TEXT_RESPONSE' || stepType === 'TEXT' || stepType === 'PLANNER_RESPONSE') && typeof step.text === 'string') {
                appendText(step.text);
              } else if ((stepType === 'TEXT_RESPONSE' || stepType === 'TEXT' || stepType === 'PLANNER_RESPONSE') && typeof step.content === 'string') {
                appendText(step.content);
              }

              const toolCalls = Array.isArray(step.tool_calls)
                ? step.tool_calls
                : step.tool_call && typeof step.tool_call === 'object'
                  ? [step.tool_call]
                  : [];
              for (const tcRaw of toolCalls) {
                if (!tcRaw || typeof tcRaw !== 'object') continue;
                const tc = tcRaw as Record<string, unknown>;
                const name = typeof tc.name === 'string' ? tc.name : typeof tc.tool === 'string' ? tc.tool : '';
                if (!name) continue;
                const id = typeof tc.id === 'string'
                  ? tc.id
                  : typeof step.step_index === 'number'
                    ? `step-${step.step_index}-${name}`
                    : `agy-t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                recordToolCall(id, name, tc.args ?? tc.input ?? tc.arguments ?? {});
              }

              if (stepType === 'TOOL_RESULT' || (step.tool_result && typeof step.tool_result === 'object')) {
                const tr = (step.tool_result && typeof step.tool_result === 'object'
                  ? step.tool_result
                  : step) as Record<string, unknown>;
                const id = typeof tr.tool_call_id === 'string'
                  ? tr.tool_call_id
                  : typeof tr.tool_use_id === 'string'
                    ? tr.tool_use_id
                    : typeof tr.id === 'string'
                      ? tr.id
                      : '';
                if (id) {
                  recordToolResult(id, tr.output ?? tr.result ?? tr.content, Boolean(tr.error || tr.is_error));
                }
              }
              return;
            }

            if (kind === 'result') {
              const resObj = (evt.result && typeof evt.result === 'object'
                ? evt.result
                : evt) as Record<string, unknown>;
              captureConversationId(resObj.conversation_id ?? evt.conversation_id ?? evt.session_id);
              if (typeof resObj.response === 'string' && resObj.response.trim()) {
                resultFallbackText = resObj.response;
              } else if (typeof evt.result === 'string' && evt.result.trim()) {
                resultFallbackText = evt.result;
              }
              const statusStr = typeof resObj.status === 'string' ? resObj.status.toUpperCase() : '';
              if (evt.is_error === true || resObj.is_error === true || statusStr === 'ERROR' || statusStr === 'FAILED') {
                resultError = (typeof resObj.error === 'string' && resObj.error)
                  || (typeof evt.error === 'string' && evt.error)
                  || (typeof resObj.response === 'string' && resObj.response)
                  || 'Antigravity CLI returned an error.';
              }
              return;
            }

            // Fallback: handle generic error event
            if (kind === 'error') {
              resultError = (typeof evt.message === 'string' && evt.message)
                || (typeof evt.error === 'string' && evt.error)
                || 'Antigravity CLI error.';
            }
          };

          let child: ChildProcess;
          try {
            child = spawn(executable, args, {
              cwd: params.workspacePath || process.cwd(),
              env: buildSanitizedAgyEnv(),
              stdio: ['pipe', 'pipe', 'pipe'],
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            finish(`Failed to launch Antigravity CLI ("${executable}"): ${msg}`);
            return;
          }

          activeChild = child;
          activeAgyProcesses.add(child);

          child.stdout?.on('data', chunk => {
            stdoutBuf += chunk.toString();
            const lines = stdoutBuf.split(/\r?\n/);
            stdoutBuf = lines.pop() ?? '';
            for (const line of lines) processLine(line);
          });

          child.stderr?.on('data', chunk => {
            stderrBuf = (stderrBuf + chunk.toString()).slice(-4000);
          });

          child.once('error', err => {
            activeAgyProcesses.delete(child);
            if (activeChild === child) activeChild = null;
            const code = (err as NodeJS.ErrnoException).code;
            const hint = code === 'ENOENT'
              ? `Antigravity CLI ("${executable}") was not found on PATH. Open Settings → Assistant → Antigravity CLI Setup to install it.`
              : `Failed to launch Antigravity CLI ("${executable}"): ${err.message}`;
            finish(hint);
          });

          child.once('close', (code, signal) => {
            activeAgyProcesses.delete(child);
            if (activeChild === child) activeChild = null;
            if (stdoutBuf.trim()) {
              processLine(stdoutBuf);
              stdoutBuf = '';
            }
            if (aborted) {
              finish();
            } else if (resultError) {
              finish(resultError);
            } else if (code !== 0) {
              const detail = stderrBuf.trim() || `exit code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`;
              finish(`Antigravity CLI exited with error: ${detail}`);
            } else {
              finish();
            }
          });

          // Prevent uncaught EPIPE if agy exits before reading stdin.
          child.stdin?.on('error', () => {});
          try {
            if (stdinPayload !== null) {
              child.stdin?.write(stdinPayload);
            }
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

