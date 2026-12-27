import { Router } from 'express';
import { randomUUID } from 'crypto';
import { sep } from 'path';
import { holdAgentLock } from '../services/agentLock';
import { isScriptedModel, runScriptedAgentLoop } from '../services/scriptedAgent';
import { loadApiKey, runAgentLoop } from '../services/anthropicAgent';
import { loadOpenAIKey, runOpenAIAgentLoop } from '../services/openaiAgent';
import { loadGeminiKey, runGeminiAgentLoop } from '../services/geminiAgent';
import { architectureGraphInitMessage, architectureGraphSystemPrompt } from '../prompts/architectureGraph';
import { revertEdit } from '../services/editSnapshots';
import { deleteRule, loadRules, ruleSummary } from '../services/commandApproval/rules';
import { rootPath } from '../state';
import { planningTool } from '../services/planning';
import Anthropic from '@anthropic-ai/sdk';
import { type ChatMessage, isValidAttachmentList, toAnthropicMessage } from '../services/chatAttachments';
import { TOOL_SCHEMAS } from '../services/fileTools';
import type { AgentLoopOptions } from '../services/agentTools';
import {
  findSubagentManager,
  getOrCreateSubagentManager,
  subscribeSubagentEvents,
} from '../services/subagents/subagentManager';
import { shouldGuardParentFileCall, type GuardedFileToolName } from '../services/subagents/fileConflictGuard';
import {
  DEFAULT_SUBAGENT_CONFIG,
  SUBAGENT_ORCHESTRATION_TOOLS,
  MENTOR_MODE_BLOCKED_TOOLS,
  normalizeDelegationLevel,
  lowestRankedModel,
  sanitizeSubagentRoles,
  type SubagentConfig,
} from '../services/subagents/types';
import { isValidId } from '../services/conversationStore';

import { GRAPH_FILE_LIMIT, focusedGraphTools, selectGraphScope } from '../services/graphScope';
import { parseContextInput, resolveGitContext, resolveIogramContext } from '../services/iogramMatch';

const router = Router();

router.post('/agent/plan/step', (req, res) => {
  const { revision, step, checked } = req.body ?? {};
  if (typeof revision !== 'string') return res.sendStatus(400);
  const result = planningTool(rootPath, 'set_plan_step', { step, checked }, plan => res.json(plan), revision);
  if (!res.headersSent) res.status(409).json({ error: result?.content });
});

router.get('/agent/status', async (_req, res) => {
  const [anthropicOk, openaiOk, geminiOk] = await Promise.all([
    loadApiKey().then(() => true).catch(() => false),
    loadOpenAIKey().then(() => true).catch(() => false),
    loadGeminiKey().then(() => true).catch(() => false),
  ]);
  res.json({ configured: anthropicOk, providers: { anthropic: anthropicOk, openai: openaiOk, google: geminiOk }, workspace: rootPath });
});

router.get('/agent/approval-rules', async (_req, res) => {
  if (!rootPath) return res.status(400).json({ error: 'No workspace open' });
  const workspace = rootPath;
  const rules = await loadRules(workspace);
  return res.json({
    rules: rules.map(rule => ({
      id: rule.id,
      label: ruleSummary(rule, workspace),
      createdAt: rule.createdAt,
      lastUsedAt: rule.lastUsedAt,
    })),
  });
});

router.delete('/agent/approval-rules/:id', async (req, res) => {
  if (!rootPath) return res.status(400).json({ error: 'No workspace open' });
  const removed = await deleteRule(rootPath, req.params.id);
  if (!removed) return res.status(404).json({ error: 'No such rule' });
  return res.json({ ok: true });
});

router.post('/agent/revert', async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { toolCallId?: string; force?: boolean };
  const { toolCallId, force } = body;
  if (!rootPath) return res.status(400).json({ error: 'No workspace open' });
  if (typeof toolCallId !== 'string' || !toolCallId.trim()) return res.status(400).json({ error: 'toolCallId is required' });

  try {
    const result = await revertEdit(rootPath, toolCallId, force === true);
    if (result.outcome === 'not-found') return res.status(404).json({ error: 'No snapshot for this edit' });
    return res.json(result);
  } catch (err: unknown) {
    return res.status(500).json({ error: err instanceof Error ? err.message : 'Revert failed' });
  }
});

router.post('/agent/chat', async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const projects = body.recentProjects;
  res.locals.recentProjects = Array.isArray(projects)
    ? projects.slice(0, 5).map((name: unknown) => typeof name === 'string' ? name : null)
    : [];
  const {
    messages,
    model,
    provider,
    activeFile,
    tutorMode,
    redactSecrets,
    conversationId,
    autoApproveAll,
    subagentConfig: rawSubagentConfig,
  } = body as {
    messages?: ChatMessage[];
    model?: string;
    provider?: string;
    activeFile?: string | null;
    tutorMode?: boolean;
    redactSecrets?: boolean;
    conversationId?: string;
    autoApproveAll?: boolean;
    subagentConfig?: {
      delegationLevel?: unknown;
      maxDepth?: unknown;
      maxSubagents?: unknown;
      allowedModels?: unknown;
      optimizeSubscriptionUsage?: unknown;
      checkCliQuota?: unknown;
      roles?: unknown;
    };
  };
  // Firewall defaults on; only an explicit `false` from the client disables it.
  const redact = redactSecrets !== false;

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'messages array is required' });
  }
  if (!messages.every(m => isValidAttachmentList(m?.attachments))) {
    return res.status(400).json({ error: 'Unsupported or oversized attachment' });
  }

  const selectedProvider = provider || 'anthropic';
  const selectedModel = model || lowestRankedModel(selectedProvider);

  const rootConversationId = isValidId(conversationId) ? conversationId : randomUUID();
  const clampInt = (v: unknown, min: number, max: number, fallback: number): number => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(v)));
  };
  const subagentConfig: SubagentConfig = {
    delegationLevel: normalizeDelegationLevel(rawSubagentConfig?.delegationLevel),
    maxDepth: clampInt(rawSubagentConfig?.maxDepth, 1, 5, DEFAULT_SUBAGENT_CONFIG.maxDepth),
    maxSubagents: clampInt(rawSubagentConfig?.maxSubagents, 1, 50, DEFAULT_SUBAGENT_CONFIG.maxSubagents),
    allowedModels: Array.isArray(rawSubagentConfig?.allowedModels)
      ? rawSubagentConfig.allowedModels.filter((m): m is string => typeof m === 'string')
      : [...DEFAULT_SUBAGENT_CONFIG.allowedModels],
    autoApproveAll: autoApproveAll === true,
    optimizeSubscriptionUsage: rawSubagentConfig?.optimizeSubscriptionUsage === true || rawSubagentConfig?.checkCliQuota === true,
    roles: sanitizeSubagentRoles(rawSubagentConfig?.roles),
  };

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const abortSignal = { aborted: false };
  // Shared with earlier turns of this conversation: subagents started with `wait: false` keep
  // running after a turn ends and wake the parent through /agent/subagents/events.
  const subagentManager = rootPath ? getOrCreateSubagentManager({
    rootConversationId,
    workspacePath: rootPath,
    config: subagentConfig,
    allToolNames: Object.keys(TOOL_SCHEMAS),
    redactSecrets: redact,
  }) : null;
  const unsubscribeSubagentEvents = rootPath
    ? subscribeSubagentEvents(rootPath, rootConversationId, (event, data) => {
      if (!abortSignal.aborted) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    })
    : () => {};

  // Stop or a closed tab ends this turn only; running subagents carry on.
  res.on('close', () => {
    abortSignal.aborted = true;
    subagentManager?.endRootTurn();
  });

  // Send an SSE comment every 15 s so the TCP connection stays alive during
  // silent periods (e.g. while the agent is executing a file-write tool call).
  const heartbeat = setInterval(() => {
    if (!abortSignal.aborted) res.write(': heartbeat\n\n');
  }, 15_000);

  // Hold the lock so the dev watcher defers file-change restarts until this
  // turn completes — otherwise a write_file call would restart the server
  // mid-turn and kill the SSE stream.
  const releaseLock = holdAgentLock();

  const latestUserInstruction = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
  subagentManager?.beginRootTurn(latestUserInstruction);

  const loopOptions: AgentLoopOptions = {
    // Mentor mode hides the tools that start subagents; the Mentor prompt tells the model to ask the user to turn it off.
    ...(tutorMode ? { allowedTools: new Set(Object.keys(TOOL_SCHEMAS).filter(name => !MENTOR_MODE_BLOCKED_TOOLS.has(name))) } : {}),
    subagentConfig,
    existingSubagents: subagentManager?.getDirectChildrenSummaries(rootConversationId) ?? [],
    totalSubagentsUsed: subagentManager?.getSubagentCount() ?? 0,
    attributionWriter: {
      kind: 'command',
      conversationId: rootConversationId,
      rootConversationId,
      agentLabel: 'Parent agent',
      runtime: 'local',
    },
    onToolIntercept: async (name, input, toolCallId) => {
        if (SUBAGENT_ORCHESTRATION_TOOLS.has(name)) {
          if (!subagentManager) {
            return { content: 'No workspace open — cannot fork subagents.', preview: 'No workspace open', error: true };
          }
          return subagentManager.executeToolForAgent(rootConversationId, 0, name, input, toolCallId);
        }
        if (subagentManager && shouldGuardParentFileCall(rootPath, name, input)) {
          return subagentManager.executeFileToolForAgent(rootConversationId, name as GuardedFileToolName, input, toolCallId);
        }
        return undefined;
      },
    };

    try {
      if (selectedProvider === 'scripted' && isScriptedModel(selectedModel)) {
  await runScriptedAgentLoop(messages, res, abortSignal, redact, loopOptions);
} else if(selectedProvider === 'openai') {
  await runOpenAIAgentLoop(messages, selectedModel, res, abortSignal, activeFile ?? null, undefined, tutorMode, redact, loopOptions);
} else if (selectedProvider === 'google') {
  await runGeminiAgentLoop(messages, selectedModel, res, abortSignal, activeFile ?? null, undefined, tutorMode, redact, loopOptions);
} else {
  const history: Anthropic.MessageParam[] = messages.map(toAnthropicMessage);
  await runAgentLoop(history, selectedModel, res, abortSignal, activeFile ?? null, undefined, tutorMode, redact, loopOptions);
}
  } catch (err: unknown) {
  if (!abortSignal.aborted) {
    const msg = err instanceof Error ? err.message : 'Internal error';
    res.write(`event: error\ndata: ${JSON.stringify({ message: msg })}\n\n`);
  }
} finally {
  clearInterval(heartbeat);
  unsubscribeSubagentEvents();
  subagentManager?.endRootTurn();
  releaseLock();
  if (!abortSignal.aborted) res.end();
}
});

// ── Background subagents ──────────────────────────────────────────────────────

/**
 * Live events for one conversation's subagents between chat turns: `subagent_update`,
 * `plan_updated`, and `subagent_finished`, which the client turns into a message that wakes the
 * parent agent. Notices that finished while no tab was listening are sent on connect.
 */
router.get('/agent/subagents/events', (req, res) => {
  const conversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId : '';
  if (!rootPath) return res.status(400).json({ error: 'No workspace is open' });
  if (!isValidId(conversationId)) return res.status(400).json({ error: 'Invalid conversationId' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let closed = false;
  const unsubscribe = subscribeSubagentEvents(rootPath, conversationId, (event, data) => {
    if (closed) throw new Error('stream closed');
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }, { notifications: true });
  const heartbeat = setInterval(() => { if (!closed) res.write(': heartbeat\n\n'); }, 15_000);
  res.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  });
});

/** Stops a conversation's running subagents without waking the parent agent. */
router.post('/agent/subagents/stop', (req, res) => {
  const conversationId = (req.body as { conversationId?: unknown } | undefined)?.conversationId;
  if (!rootPath) return res.status(400).json({ error: 'No workspace is open' });
  if (!isValidId(conversationId)) return res.status(400).json({ error: 'Invalid conversationId' });
  const stopped = findSubagentManager(rootPath, conversationId)?.stopRunningSubagents() ?? 0;
  return res.json({ stopped });
});

// ── System graph generation (agentic — reads the actual workspace) ────────────

router.post('/system-graph/generate', async (req, res) => {
  const { model, provider: providerId } = (req.body ?? {}) as { model?: string; provider?: string };

  const workspace = rootPath;
  if (!workspace) return res.status(400).json({ error: 'No workspace is open' });

  // Seed the graph with what the user is looking at (open tabs, else agent-touched files, else
  // recent commits), or, from the menu's Git button, with uncommitted changes or the last commit.
  const rawGitSource = (req.body as { gitSource?: unknown } | undefined)?.gitSource;
  if (rawGitSource !== undefined && rawGitSource !== 'changes' && rawGitSource !== 'lastCommit') {
    return res.status(400).json({ error: 'gitSource must be "changes" or "lastCommit"' });
  }
  const gitSource = rawGitSource;
  let seeds: string[];
  let tier: string | null;
  if (gitSource) {
    const context = await resolveGitContext(workspace);
    if (!context || context.source !== gitSource) {
      return res.status(409).json({ error: 'Git changes have shifted. Check the iogram menu and try again.' });
    }
    seeds = context.files;
    tier = gitSource;
  } else {
    const context = await resolveIogramContext(workspace, parseContextInput(req.body));
    seeds = context.files.map(file => file.path);
    tier = context.tier;
  }
  const scope = await selectGraphScope(workspace, seeds, Boolean(gitSource));
  if (scope.kind === 'needs-file') {
    return res.status(400).json({ error: `This workspace has more than ${GRAPH_FILE_LIMIT} files. Open a workspace file and Generate again to build a focused iogram.` });
  }

  const selectedProvider = providerId || 'anthropic';
  const selectedModel = model || lowestRankedModel(selectedProvider);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const abortSignal = { aborted: false };
  res.on('close', () => { abortSignal.aborted = true; });

  const focus = scope.kind === 'focused' ? {
    anchor: scope.anchor.split(sep).join('/'),
    files: scope.files.map(file => file.split(sep).join('/')),
  } : undefined;
  const graphSystemPrompt = architectureGraphSystemPrompt(workspace, focus, seeds);
  const initMessage = focus ? 'Generate the focused architecture diagram in JSON.' : architectureGraphInitMessage;
  const options = scope.kind === 'focused' ? focusedGraphTools(scope) : undefined;
  res.write(`event: graph_scope\ndata: ${JSON.stringify({
    tier,
    seedCount: seeds.length,
    ...(focus ? { anchor: focus.anchor, fileCount: focus.files.length } : {}),
  })}\n\n`);

  try {
    const args = [selectedModel, res, abortSignal, null, graphSystemPrompt, undefined, undefined, options] as const;
    if (selectedProvider === 'openai') {
      await runOpenAIAgentLoop([{ role: 'user', content: initMessage }], ...args);
    } else if (selectedProvider === 'google') {
      await runGeminiAgentLoop([{ role: 'user', content: initMessage }], ...args);
    } else {
      const history: Anthropic.MessageParam[] = [{ role: 'user', content: initMessage }];
      await runAgentLoop(history, ...args);
    }
  } catch (err: unknown) {
    if (!abortSignal.aborted) {
      const msg = err instanceof Error ? err.message : 'Internal error';
      res.write(`event: error\ndata: ${JSON.stringify({ message: msg })}\n\n`);
    }
  } finally {
    if (!abortSignal.aborted) res.end();
  }
});

export default router;
