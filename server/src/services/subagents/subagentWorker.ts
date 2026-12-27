import 'dotenv/config';
import type Anthropic from '@anthropic-ai/sdk';
import type { Response } from 'express';
import { setRootPathMemoryOnly } from '../../state';
import { runAgentLoop } from '../anthropicAgent';
import { runOpenAIAgentLoop } from '../openaiAgent';
import { runGeminiAgentLoop } from '../geminiAgent';
import { isScriptedModel, runScriptedAgentLoop } from '../scriptedAgent';
import { type ChatMessage, toAnthropicMessage } from '../chatAttachments';
import type { ToolResult } from '../fileTools';
import type { AgentLoopOptions } from '../agentTools';
import { killAllRunningTerminalCommands } from '../terminalCommands';

export type ParentToWorkerMessage =
  | {
      type: 'init';
      id: string;
      parentId: string;
      rootId: string;
      depth: number;
      summary: string;
      workspacePath: string;
      provider: 'anthropic' | 'openai' | 'google' | 'scripted';
      model: string;
      systemPrompt: string;
      allowedTools: string[];
      redactSecrets: boolean;
      initialHistory?: ChatMessage[];
      initialUiMessages?: unknown[];
    }
  | { type: 'turn'; turnId: string; message: string }
  | { type: 'rpc_result'; rpcId: string; result: ToolResult }
  | { type: 'abort' }
  | { type: 'shutdown' };

export type WorkerToParentMessage =
  | { type: 'ready' }
  | {
      type: 'event';
      event: 'state_snapshot' | 'text_delta' | 'thought_delta' | 'tool_call' | 'tool_result' | 'command_output';
      data: Record<string, unknown>;
    }
  | { type: 'rpc'; rpcId: string; toolName: string; input: Record<string, unknown>; toolCallId?: string }
  | {
      type: 'turn_complete';
      turnId: string;
      text: string;
      error?: string;
      history: ChatMessage[];
      uiMessages: unknown[];
    };

type UIBlock =
  | { type: 'text'; content: string }
  | { type: 'thought'; content: string }
  | { type: 'tool'; id: string; name: string; input: Record<string, unknown>; result?: string; error?: boolean; pending: boolean };

type UIMessage =
  | { id: string; role: 'user'; content: string; timestamp: number }
  | { id: string; role: 'assistant'; blocks: UIBlock[]; isStreaming: boolean; timestamp: number };

export const RPC_TOOLS = new Set<string>([
  'fork_subagent',
  'wait_subagent',
  'message_subagent',
  'list_subagents',
  'check_cli_quota',
  'set_plan_step',
  'append_plan_note',
  'read_file',
  'write_file',
  'edit_file',
]);

const TOOL_HISTORY_OPEN = '<tool_history>';
const TOOL_HISTORY_CLOSE = '</tool_history>';
const MAX_TOOL_INPUT_CHARS = 600;
const MAX_TOOL_RESULT_CHARS = 1500;
const MAX_TOTAL_TOOL_HISTORY_CHARS = 12_000;

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…[truncated]`;
}

/**
 * Formats an assistant turn's structured tool calls + results alongside its prose reply
 * in a provider-agnostic representation so resurrected subagents retain prior tool context
 * even when switching models/providers across turns.
 */
export function formatAssistantTurnWithTools(
  capturedText: string,
  blocks: readonly UIBlock[],
): string {
  const toolBlocks = blocks.filter(
    (b): b is Extract<UIBlock, { type: 'tool' }> => b.type === 'tool',
  );
  if (toolBlocks.length === 0) return capturedText;

  const entries: Array<Record<string, unknown>> = [];
  let budget = MAX_TOTAL_TOOL_HISTORY_CHARS;

  for (const tb of toolBlocks) {
    let inputSerialized = '{}';
    try {
      inputSerialized = truncate(JSON.stringify(tb.input ?? {}), MAX_TOOL_INPUT_CHARS);
    } catch {
      inputSerialized = '{}';
    }
    const outputSerialized = tb.result !== undefined ? truncate(String(tb.result), MAX_TOOL_RESULT_CHARS) : undefined;
    const entry = {
      tool: tb.name,
      input: inputSerialized,
      status: tb.error ? 'error' : 'ok',
      ...(outputSerialized !== undefined ? { output: outputSerialized } : {}),
    };
    const cost = JSON.stringify(entry).length;
    if (budget - cost < 0 && entries.length > 0) {
      entries.push({ omittedTools: toolBlocks.length - entries.length });
      break;
    }
    budget -= cost;
    entries.push(entry);
  }

  const toolSection = `${TOOL_HISTORY_OPEN}\n${JSON.stringify(entries, null, 2)}\n${TOOL_HISTORY_CLOSE}`;
  const trimmed = capturedText.trim();
  return trimmed ? `${toolSection}\n\n${capturedText}` : toolSection;
}

/**
 * Enriches hydrated assistant history messages with structured tool history from
 * persisted uiMessages when older records did not yet store tool calls in history.
 */
export function hydrateHistoryWithUiTools(
  initialHistory: readonly ChatMessage[],
  initialUiMessages: readonly unknown[],
): ChatMessage[] {
  const uiAssistants = initialUiMessages.filter(
    (m): m is Extract<UIMessage, { role: 'assistant' }> =>
      Boolean(m) && typeof m === 'object'
      && (m as { role?: unknown }).role === 'assistant'
      && Array.isArray((m as { blocks?: unknown }).blocks),
  );
  let assistantIdx = 0;
  return initialHistory.map(msg => {
    if (msg.role !== 'assistant') return msg;
    const uiMsg = uiAssistants[assistantIdx++];
    if (!uiMsg || msg.content.includes(TOOL_HISTORY_OPEN)) return msg;
    return {
      ...msg,
      content: formatAssistantTurnWithTools(msg.content, uiMsg.blocks),
    };
  });
}

/**
 * Ensures valid user/assistant alternation before appending a new user turn.
 * When resurrecting a subagent whose previous turn failed or was aborted before
 * producing an assistant reply, inserts a brief assistant placeholder so
 * Anthropic/Gemini do not reject consecutive user messages.
 */
export function appendUserTurnWithAlternation(
  priorHistory: readonly ChatMessage[],
  message: string,
): ChatMessage[] {
  const next = [...priorHistory];
  if (next.length > 0 && next[next.length - 1].role === 'user') {
    next.push({ role: 'assistant', content: '[Previous turn ended before a reply was produced.]' });
  }
  next.push({ role: 'user', content: message });
  return next;
}

function sendToParent(msg: WorkerToParentMessage) {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

let initialized: Extract<ParentToWorkerMessage, { type: 'init' }> | null = null;
let history: ChatMessage[] = [];
let uiMessages: UIMessage[] = [];
let activeAbort: { aborted: boolean } | null = null;
const pendingRpcs = new Map<string, (result: ToolResult) => void>();
let rpcCounter = 0;

function callParentRpc(toolName: string, input: Record<string, unknown>, toolCallId?: string): Promise<ToolResult> {
  return new Promise<ToolResult>((resolve) => {
    const rpcId = `rpc-${++rpcCounter}-${Date.now()}`;
    pendingRpcs.set(rpcId, resolve);
    sendToParent({ type: 'rpc', rpcId, toolName, input, ...(toolCallId ? { toolCallId } : {}) });
  });
}

function createWorkerSseAdapter(
  assistantMsg: Extract<UIMessage, { role: 'assistant' }>,
  onText: (delta: string) => void,
  emitSnapshot: () => void,
): Response {
  let buffer = '';
  let lastSnapshotAt = 0;

  const maybeEmitSnapshot = (force = false) => {
    const now = Date.now();
    if (force || now - lastSnapshotAt >= 250) {
      lastSnapshotAt = now;
      emitSnapshot();
    }
  };

  const handleEvent = (eventName: string, payload: Record<string, unknown>) => {
    if (eventName === 'text_delta') {
      const text = String(payload.text ?? '');
      onText(text);
      const last = assistantMsg.blocks[assistantMsg.blocks.length - 1];
      if (last?.type === 'text') last.content += text;
      else assistantMsg.blocks.push({ type: 'text', content: text });
      sendToParent({ type: 'event', event: 'text_delta', data: payload });
      maybeEmitSnapshot(false);
    } else if (eventName === 'thought_delta') {
      const text = String(payload.text ?? '');
      const last = assistantMsg.blocks[assistantMsg.blocks.length - 1];
      if (last?.type === 'thought') last.content += text;
      else assistantMsg.blocks.push({ type: 'thought', content: text });
      sendToParent({ type: 'event', event: 'thought_delta', data: payload });
      maybeEmitSnapshot(false);
    } else if (eventName === 'tool_call') {
      assistantMsg.blocks.push({
        type: 'tool',
        id: String(payload.id ?? ''),
        name: String(payload.name ?? ''),
        input: (payload.input as Record<string, unknown>) ?? {},
        pending: true,
      });
      sendToParent({ type: 'event', event: 'tool_call', data: payload });
      maybeEmitSnapshot(true);
    } else if (eventName === 'tool_result') {
      const id = String(payload.tool_use_id ?? '');
      const block = assistantMsg.blocks.find((b): b is Extract<UIBlock, { type: 'tool' }> => b.type === 'tool' && b.id === id);
      if (block) {
        block.result = String(payload.preview ?? '');
        block.error = Boolean(payload.error);
        block.pending = false;
      }
      sendToParent({ type: 'event', event: 'tool_result', data: payload });
      maybeEmitSnapshot(true);
    } else if (eventName === 'command_output') {
      sendToParent({ type: 'event', event: 'command_output', data: payload });
    }
  };

  const fakeRes = {
    locals: {},
    write(chunk: string) {
      buffer += chunk;
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        if (!frame.trim()) continue;
        let eventName = '';
        let dataStr = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('event: ')) eventName = line.slice(7).trim();
          else if (line.startsWith('data: ')) dataStr = line.slice(6).trim();
        }
        if (!eventName || !dataStr) continue;
        try {
          handleEvent(eventName, JSON.parse(dataStr) as Record<string, unknown>);
        } catch {
          // ignore malformed event payload
        }
      }
      return true;
    },
    end() { return this; },
  };

  return fakeRes as unknown as Response;
}

async function handleTurn(turnId: string, message: string) {
  if (!initialized) {
    sendToParent({ type: 'turn_complete', turnId, text: '', error: 'Worker not initialized', history, uiMessages });
    return;
  }

  const abortSignal = { aborted: false };
  activeAbort = abortSignal;

  const userMsg: Extract<UIMessage, { role: 'user' }> = {
    id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: message,
    timestamp: Date.now(),
  };
  const assistantMsg: Extract<UIMessage, { role: 'assistant' }> = {
    id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'assistant',
    blocks: [],
    isStreaming: true,
    timestamp: Date.now(),
  };

  history = appendUserTurnWithAlternation(history, message);
  uiMessages = [...uiMessages, userMsg, assistantMsg];

  let capturedText = '';
  const emitSnapshot = () => {
    sendToParent({
      type: 'event',
      event: 'state_snapshot',
      data: { history, uiMessages },
    });
  };
  emitSnapshot();

  const res = createWorkerSseAdapter(
    assistantMsg,
    delta => { capturedText += delta; },
    emitSnapshot,
  );

  const loopOptions: AgentLoopOptions = {
    allowedTools: new Set(initialized.allowedTools),
    autoApproveTerminal: true,
    isSubagent: true,
    onToolIntercept: async (toolName, input, toolCallId) => {
      if (!RPC_TOOLS.has(toolName)) return undefined;
      return callParentRpc(toolName, input, toolCallId);
    },
    onCommandCapture: async (phase, toolCallId) => {
      await callParentRpc('__command_capture', { phase, toolCallId }, toolCallId);
    },
  };

  try {
    if (initialized.provider === 'scripted' && isScriptedModel(initialized.model)) {
      await runScriptedAgentLoop(history, res, abortSignal, initialized.redactSecrets, loopOptions);
    } else if (initialized.provider === 'openai') {
      await runOpenAIAgentLoop(
        history,
        initialized.model,
        res,
        abortSignal,
        null,
        initialized.systemPrompt,
        false,
        initialized.redactSecrets,
        loopOptions,
      );
    } else if (initialized.provider === 'google') {
      await runGeminiAgentLoop(
        history,
        initialized.model,
        res,
        abortSignal,
        null,
        initialized.systemPrompt,
        false,
        initialized.redactSecrets,
        loopOptions,
      );
    } else {
      const anthropicHistory: Anthropic.MessageParam[] = history.map(toAnthropicMessage);
      await runAgentLoop(
        anthropicHistory,
        initialized.model,
        res,
        abortSignal,
        null,
        initialized.systemPrompt,
        false,
        initialized.redactSecrets,
        loopOptions,
      );
    }

    assistantMsg.isStreaming = false;
    for (const b of assistantMsg.blocks) {
      if (b.type === 'tool') b.pending = false;
    }

    if (abortSignal.aborted) {
      assistantMsg.blocks.push({ type: 'text', content: '_Subagent aborted._' });
      sendToParent({ type: 'turn_complete', turnId, text: capturedText, error: 'Subagent aborted', history, uiMessages });
      return;
    }

    const assistantHistoryContent = formatAssistantTurnWithTools(capturedText, assistantMsg.blocks);
    history = [...history, { role: 'assistant', content: assistantHistoryContent }];
    sendToParent({ type: 'turn_complete', turnId, text: capturedText, history, uiMessages });
  } catch (err) {
    assistantMsg.isStreaming = false;
    for (const b of assistantMsg.blocks) {
      if (b.type === 'tool') b.pending = false;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    assistantMsg.blocks.push({ type: 'text', content: `Error: ${errMsg}` });
    sendToParent({ type: 'turn_complete', turnId, text: capturedText, error: errMsg, history, uiMessages });
  } finally {
    if (activeAbort === abortSignal) activeAbort = null;
  }
}

process.on('message', (raw: ParentToWorkerMessage) => {
  if (!raw || typeof raw !== 'object') return;
  if (raw.type === 'init') {
    initialized = raw;
    setRootPathMemoryOnly(raw.workspacePath);
    const rawHistory = Array.isArray(raw.initialHistory) ? [...raw.initialHistory] : [];
    const rawUi = Array.isArray(raw.initialUiMessages) ? [...(raw.initialUiMessages as UIMessage[])] : [];
    history = hydrateHistoryWithUiTools(rawHistory, rawUi);
    uiMessages = rawUi;
    sendToParent({ type: 'ready' });
  } else if (raw.type === 'turn') {
    void handleTurn(raw.turnId, raw.message);
  } else if (raw.type === 'rpc_result') {
    const resolver = pendingRpcs.get(raw.rpcId);
    if (resolver) {
      pendingRpcs.delete(raw.rpcId);
      resolver(raw.result);
    }
  } else if (raw.type === 'abort') {
    if (activeAbort) activeAbort.aborted = true;
    killAllRunningTerminalCommands();
    for (const [rpcId, resolver] of pendingRpcs.entries()) {
      pendingRpcs.delete(rpcId);
      resolver({ content: 'Aborted', preview: 'Aborted', error: true });
    }
  } else if (raw.type === 'shutdown') {
    if (activeAbort) activeAbort.aborted = true;
    killAllRunningTerminalCommands();
    process.exit(0);
  }
});

