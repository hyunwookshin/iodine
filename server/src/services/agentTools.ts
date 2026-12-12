import { randomUUID } from 'crypto';
import path from 'path';
import { Response } from 'express';
import { executeTool } from './fileTools';
import { isPlanning, planningTool } from './planning';
import { gitSync } from './gitTools';
import { requestTerminalApproval, runTerminalCommand } from './terminalCommands';
import { rootPath } from '../state';
import { redactSecrets } from './redactSecrets';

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
) {
  const result = planningTool(rootPath, name, input, plan => {
    res.write(`event: plan_updated\ndata: ${JSON.stringify(plan)}\n\n`);
  }) ?? await executeAgentToolRaw(name, input, res, abortSignal, toolCallId);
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
    return gitSync(input, res, abortSignal, toolCallId);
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

  const id = toolCallId ?? randomUUID();
  const planning = isPlanning(rootPath);
  const approved = await requestTerminalApproval({ id, command, reason, longRunning }, res, abortSignal);
  if (!approved) {
    return {
      content: 'The user rejected or did not respond to the terminal command request. Do not run it. Explain what could not be completed or propose a safe alternative.',
      preview: 'Command rejected by user',
      error: true,
    };
  }

  return runTerminalCommand({ id, command, reason, longRunning, planning }, (stream, data) => {
    if (!abortSignal.aborted) {
      res.write(`event: command_output\ndata: ${JSON.stringify({ id, stream, data })}\n\n`);
    }
  });
}
