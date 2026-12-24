import fs from 'fs';
import path from 'path';
import type { Response } from 'express';
import { executeAgentTool, type AgentLoopOptions } from './agentTools';
import { rootPath } from '../state';

export { isScriptedModel, scriptedModelsEnabled } from './scriptedModel';

/**
 * A fake model for end-to-end tests. With `IODINE_TEST_MODE=1`, any model ID starting with
 * `scripted` replays tool calls and text from the JSON script at `IODINE_SCRIPTED_MODEL_SCRIPT`
 * instead of calling an LLM. Everything after the model is real: tool execution, subagents,
 * file guards, planning, snapshots. Subagent workers inherit the environment, so they use the
 * same script.
 *
 * The script is re-read on every turn, so a test can change it between turns:
 *
 *   { "rules": [
 *     { "when": "edit the file", "steps": [
 *       { "tool": { "name": "edit_file", "input": { "path": "a.ts", "old_string": "1", "new_string": "2" } } },
 *       { "text": "Done." } ] } ] }
 *
 * The first rule whose `when` regex matches the latest user message runs. Each step is one model
 * response, done in order: wait for `waitFor.file` (workspace-relative) to exist, stream `text`,
 * then run `tool` / `tools`. String inputs of the form `${last:/regex/}` take the first capture
 * group from the previous tool result in the turn, and `${user:/regex/}` from the user message.
 */

const WAIT_POLL_MS = 50;
const DEFAULT_WAIT_TIMEOUT_MS = 20_000;

interface ScriptedTool { name: string; input?: Record<string, unknown> }
interface ScriptedStep {
  waitFor?: { file: string; timeoutMs?: number };
  text?: string;
  tool?: ScriptedTool;
  tools?: ScriptedTool[];
}
interface ScriptedRule { when: string; steps: ScriptedStep[] }

function loadRules(): ScriptedRule[] {
  const file = process.env.IODINE_SCRIPTED_MODEL_SCRIPT;
  if (!file) throw new Error('IODINE_SCRIPTED_MODEL_SCRIPT is not set');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { rules?: ScriptedRule[] };
  return Array.isArray(parsed.rules) ? parsed.rules : [];
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '')).join('\n');
  }
  return '';
}

function fillTemplates(value: unknown, sources: { last: string; user: string }): unknown {
  if (typeof value === 'string') {
    const match = value.match(/^\$\{(last|user):\/(.+)\/\}$/s);
    if (!match) return value;
    const found = sources[match[1] as 'last' | 'user'].match(new RegExp(match[2], 's'));
    if (!found) throw new Error(`Script template ${value} found nothing in the ${match[1]} text`);
    return found[1] ?? found[0];
  }
  if (Array.isArray(value)) return value.map(item => fillTemplates(item, sources));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTemplates(v, sources)]));
  }
  return value;
}

async function waitForFile(file: string, timeoutMs: number, abortSignal: { aborted: boolean }): Promise<boolean> {
  const target = path.resolve(rootPath ?? process.cwd(), file);
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(target)) {
    if (abortSignal.aborted || Date.now() > deadline) return false;
    await new Promise(resolve => setTimeout(resolve, WAIT_POLL_MS));
  }
  return true;
}

function writeSSE(res: Response, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Same events and tool path as the real agent loops: text_delta, tool_call, tool_result, done. */
export async function runScriptedAgentLoop(
  messages: readonly { role: string; content: unknown }[],
  res: Response,
  abortSignal: { aborted: boolean },
  redact: boolean,
  options?: AgentLoopOptions,
) {
  const user = messageText([...messages].reverse().find(m => m.role === 'user')?.content);
  const rule = loadRules().find(r => new RegExp(r.when, 's').test(user));
  if (!rule) {
    writeSSE(res, 'text_delta', { text: `No script rule matched: ${user.slice(0, 200)}` });
    writeSSE(res, 'done', {});
    return;
  }

  let last = '';
  let callCount = 0;
  for (const step of rule.steps) {
    if (abortSignal.aborted) return;
    if (step.waitFor && !(await waitForFile(step.waitFor.file, step.waitFor.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS, abortSignal))) {
      if (abortSignal.aborted) return;
      throw new Error(`Scripted model timed out waiting for ${step.waitFor.file}`);
    }
    if (step.text) writeSSE(res, 'text_delta', { text: step.text });
    for (const tool of [...(step.tool ? [step.tool] : []), ...(step.tools ?? [])]) {
      if (abortSignal.aborted) return;
      const id = `scripted_${Date.now().toString(36)}_${callCount++}`;
      const input = fillTemplates(tool.input ?? {}, { last, user }) as Record<string, unknown>;
      writeSSE(res, 'tool_call', { id, name: tool.name, input, approval_id: tool.name === 'run_terminal_command' ? id : undefined });
      const result = await executeAgentTool(tool.name, input, res, abortSignal, id, redact, options);
      writeSSE(res, 'tool_result', { tool_use_id: id, name: tool.name, preview: result.preview, error: result.error });
      last = typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
    }
  }
  if (!abortSignal.aborted) writeSSE(res, 'done', {});
}
