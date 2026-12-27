import { randomUUID } from 'crypto';
import path from 'path';
import { Response } from 'express';
import { executeTool, type ToolResult } from './fileTools';
import { isPlanning, planPath, planningTool } from './planning';
import { gitSync } from './gitTools';
import { requestTerminalApproval, runTerminalCommand } from './terminalCommands';
import { executeWebFetch } from './webFetch';
import { MAX_BLOCKING_SLEEP_SECONDS, blockingSleepSeconds, formatDuration, parseTimerRequest } from './timers';
import { rootPath } from '../state';
import { createStreamingRedactor, redactSecrets } from './redactSecrets';
import { beginCommandCapture, endCommandCapture, type AttributionWriterContext } from './attribution';
import {
  SUBAGENT_BLOCKED_TOOLS,
  type ExistingSubagentSummary,
  type SubagentConfig,
} from './subagents/types';

export interface AgentLoopOptions {
  /** When provided, only tool names in this set are exposed to the model and permitted to execute. */
  allowedTools?: ReadonlySet<string>;
  /** When true, terminal commands execute directly without interactive user approval prompts. */
  autoApproveTerminal?: boolean;
  /** Marks execution as a subagent (blocks UI/planning-mode tools and direct plan.md writes). */
  isSubagent?: boolean;
  /** Optional interceptor for orchestration / IPC-routed tools (e.g., fork_subagent, plan progress RPC). */
  onToolIntercept?: (name: string, input: Record<string, unknown>, toolCallId?: string) => Promise<ToolResult | undefined>;
  /** Attribution metadata for terminal commands run by this agent. */
  attributionWriter?: AttributionWriterContext;
  /** Optional callback to open/close server-side command capture (used by worker processes over IPC). */
  onCommandCapture?: (phase: 'start' | 'end', toolCallId: string) => Promise<void>;
  /** Subagent configuration surfaced to the parent agent's system prompt. */
  subagentConfig?: SubagentConfig;
  /** Existing direct child subagents hydrated from disk so the parent can resurrect/reuse them. */
  existingSubagents?: readonly ExistingSubagentSummary[];
  /** Total subagents already used across this root conversation tree. */
  totalSubagentsUsed?: number;
}

/**
 * Runs an agent tool and, when `redact` is on, masks secrets in the result
 * before it goes back to the model. Single choke point for every provider.
 */
export async function executeAgentTool(
  name: string,
  input: Record<string, unknown>,
  res: Response,
  abortSignal: { aborted: boolean },
  toolCallId?: string,
  redact: boolean = true,
  options?: AgentLoopOptions,
) {
  if (options?.allowedTools && !options.allowedTools.has(name)) {
    return { content: `Tool "${name}" is not available for this agent.`, preview: 'Tool not permitted', error: true };
  }
  if (options?.isSubagent) {
    if (SUBAGENT_BLOCKED_TOOLS.has(name)) {
      return { content: `Tool "${name}" is disabled in subagents.`, preview: 'Tool disabled in subagent', error: true };
    }
    if (rootPath && typeof input.path === 'string') {
      const target = path.resolve(rootPath, input.path);
      if (target === planPath(rootPath)) {
        return {
          content: 'Subagents cannot directly read or edit the plan file. Use set_plan_step or append_plan_note instead.',
          preview: 'Direct plan access blocked in subagent',
          error: true,
        };
      }
    }
  }

  let result: ToolResult | undefined;
  if (options?.onToolIntercept) {
    result = await options.onToolIntercept(name, input, toolCallId);
  }
  if (!result) {
    result = planningTool(rootPath, name, input, plan => {
      res.write(`event: plan_updated\ndata: ${JSON.stringify(plan)}\n\n`);
    }) ?? await executeAgentToolRaw(name, input, res, abortSignal, toolCallId, redact, options);
  }
  if (!redact) return result;
  return {
    ...result,
    content: typeof result.content === 'string' ? redactSecrets(result.content) : result.content,
    preview: typeof result.preview === 'string' ? redactSecrets(result.preview) : result.preview,
  };
}

async function executeAgentToolRaw(
  name: string,
  input: Record<string, unknown>,
  res: Response,
  abortSignal: { aborted: boolean },
  toolCallId?: string,
  redact: boolean = true,
  options?: AgentLoopOptions,
) {
  if (name === 'switch_project') {
    const projects: (string | null)[] = res.locals?.recentProjects ?? [];
    const index = input.index;
    if (index === 0) {
      res.locals.projectsInspected = true;
      const content = projects.length ? JSON.stringify(projects.map((name, i) => ({ index: i + 1, name }))) : 'No other recent projects.';
      return { content, preview: content, error: false };
    }
    if (abortSignal.aborted || !res.locals?.projectsInspected || res.locals.projectQueued ||
        typeof index !== 'number' || !Number.isInteger(index) || index < 1 || index > 5 || !projects[index - 1]) {
      return { content: 'Select one valid project after inspecting with index 0.', preview: 'Invalid project selection', error: true };
    }
    res.locals.projectQueued = true;
    res.write(`event: switch_project\ndata: ${JSON.stringify({ index })}\n\n`);
    const content = `Queued switch to ${projects[index - 1]} after this reply. End the turn now.`;
    return { content, preview: content, error: false };
  }

  if (name === 'set_timer') {
    const request = parseTimerRequest(input);
    if ('error' in request) {
      return { content: request.error, preview: request.error, error: true };
    }
    const id = toolCallId ?? randomUUID();
    res.write(`event: timer_set\ndata: ${JSON.stringify({ id, seconds: request.seconds, note: request.note })}\n\n`);
    const duration = formatDuration(request.seconds);
    return {
      content: `Timer set for ${duration}. End your turn now: briefly tell the user what you are waiting for. When it fires you will receive a message starting with "Timer fired" and can continue from there. The user can cancel it.`,
      preview: `Timer set for ${duration}: ${request.note}`,
      error: false,
    };
  }

  if (name === 'open_file') {
    let filePath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!filePath) {
      return { content: 'path is required', preview: 'path is required', error: true };
    }
    // Some models (e.g. Gemini) may return a workspace-relative path; resolve to absolute.
    if (!path.isAbsolute(filePath) && rootPath) {
      filePath = path.join(rootPath, filePath);
    }
    // Models sometimes return integer args as strings; accept both.
    const toInt = (v: unknown, fallback: number): number => {
      if (typeof v === 'number') return Math.floor(v);
      if (typeof v === 'string') { const n = parseInt(v, 10); return isNaN(n) ? fallback : n; }
      return fallback;
    };
    const line = toInt(input.line, 1);
    const endLine = toInt(input.end_line, line);
    const startCol = typeof input.start_col !== 'undefined' ? toInt(input.start_col, 1) : undefined;
    const endCol = typeof input.end_col !== 'undefined' ? toInt(input.end_col, 1) : undefined;
    if (!abortSignal.aborted) {
      res.write(`event: open_file\ndata: ${JSON.stringify({ path: filePath, line, endLine, startCol, endCol })}\n\n`);
    }
    return { content: `Opened ${filePath} at line ${line}`, preview: `Opened ${filePath}:${line}`, error: false };
  }

  if (name === 'invoke_summary') {
    let filePath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!filePath) {
      return { content: 'path is required', preview: 'path is required', error: true };
    }
    // Resolve to absolute if workspace-relative
    if (!path.isAbsolute(filePath) && rootPath) {
      filePath = path.join(rootPath, filePath);
    }
    if (!abortSignal.aborted) {
      res.write(`event: invoke_summary\ndata: ${JSON.stringify({ path: filePath })}\n\n`);
    }
    return { content: `Summary view opened for ${filePath}`, preview: `Summary: ${path.basename(filePath)}`, error: false };
  }

  if (name === 'git_commit_compose') {
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!message) {
      return { content: 'message is required', preview: 'message is required', error: true };
    }
    if (!abortSignal.aborted) {
      res.write(`event: git_commit_compose\ndata: ${JSON.stringify({ message })}\n\n`);
    }
    return {
      content: 'Commit message populated for user review. No commit was created.',
      preview: 'Commit message populated for review',
      error: false,
    };
  }

  if (name === 'git_sync') {
    return gitSync(input, res, abortSignal, toolCallId, redact);
  }

  if (name === 'web_fetch') {
    return executeWebFetch(input, res, abortSignal, toolCallId);
  }

  if (name !== 'run_terminal_command') return executeTool(name, input, toolCallId);

  const command = typeof input.command === 'string' ? input.command.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const longRunning = input.longRunning === true;

  if (!command || !reason) {
    return {
      content: 'command and reason are required',
      preview: 'command and reason are required',
      error: true,
    };
  }

  // A long sleep blocks the whole conversation; the root agent should set a timer and end its turn.
  if (!options?.isSubagent) {
    const sleepSeconds = blockingSleepSeconds(command);
    if (sleepSeconds > MAX_BLOCKING_SLEEP_SECONDS) {
      const content = `Not run: \`sleep\` for ${formatDuration(Math.round(sleepSeconds))} would block the conversation. Call set_timer with the wait in seconds and a note saying what to check, then end your turn; you will be woken up when it fires. Sleeps up to ${MAX_BLOCKING_SLEEP_SECONDS}s are fine.`;
      return { content, preview: 'Long sleep refused: use set_timer', error: true };
    }
  }

  const id = toolCallId ?? randomUUID();
  const planning = isPlanning(rootPath);
  if (!options?.autoApproveTerminal) {
    const approved = await requestTerminalApproval({ id, command, reason, longRunning }, res, abortSignal);
    if (!approved) {
      return {
        content: 'The user rejected or did not respond to the terminal command request. Do not run it. Explain what could not be completed or propose a safe alternative.',
        preview: 'Command rejected by user',
        error: true,
      };
    }
  }

  const emitStreamChunk = (stream: 'stdout' | 'stderr', data: string) => {
    if (!abortSignal.aborted) {
      res.write(`event: command_output\ndata: ${JSON.stringify({ id, stream, data })}\n\n`);
    }
  };
  const stdoutRedactor = createStreamingRedactor(redact, data => emitStreamChunk('stdout', data));
  const stderrRedactor = createStreamingRedactor(redact, data => emitStreamChunk('stderr', data));

  if (options?.onCommandCapture) {
    try { await options.onCommandCapture('start', id); } catch { /* best effort */ }
  } else if (rootPath && options?.attributionWriter && !longRunning) {
    beginCommandCapture({
      workspacePath: rootPath,
      toolCallId: id,
      writer: options.attributionWriter,
    });
  }

  let cmdResult: ToolResult;
  try {
    cmdResult = await runTerminalCommand({ id, command, reason, longRunning, planning }, (stream, data) => {
      if (stream === 'stdout') stdoutRedactor.push(data);
      else stderrRedactor.push(data);
    });
  } finally {
    if (options?.onCommandCapture) {
      try { await options.onCommandCapture('end', id); } catch { /* best effort */ }
    } else if (rootPath && options?.attributionWriter && !longRunning) {
      try { await endCommandCapture(id); } catch { /* best effort */ }
    }
  }
  stdoutRedactor.flush();
  stderrRedactor.flush();
  return cmdResult;
}
