import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_SCHEMAS } from '../src/services/fileTools';
import { executeAgentTool } from '../src/services/agentTools';
import { planningTool } from '../src/services/planning';
import { deleteConversationWithDescendants, readConversation } from '../src/services/conversationStore';
import { setRootPathMemoryOnly } from '../src/state';
import {
  SubagentManager,
  cancelAllSubagentsForWorkspace,
  cancelSubagentsForConversation,
} from '../src/services/subagents/subagentManager';
import { SubagentRuntimeRegistry } from '../src/services/subagents/runtimeRegistry';
import { LocalProcessSubagentRuntime } from '../src/services/subagents/localProcessRuntime';
import { buildParentSubagentGuidance, buildSubagentSystemPrompt } from '../src/services/subagents/subagentPrompt';
import {
  appendUserTurnWithAlternation,
  formatAssistantTurnWithTools,
  hydrateHistoryWithUiTools,
} from '../src/services/subagents/subagentWorker';
import {
  DEFAULT_SUBAGENT_DELEGATION_LEVEL,
  FALLBACK_SUBAGENT_MODEL,
  RUNTIME_CAPABILITIES,
  computeAllowedSubagentTools,
  normalizeDelegationLevel,
  resolveSubagentModel,
  type SubagentDelegationLevel,
  type SubagentHandle,
  type SubagentRuntime,
  type SubagentSpawnParams,
  type SubagentTurnResult,
} from '../src/services/subagents/types';

class FakeLocalRuntime implements SubagentRuntime {
  readonly kind = 'local' as const;
  readonly capabilities = RUNTIME_CAPABILITIES.local;
  readonly spawned: SubagentSpawnParams[] = [];

  constructor(
    private readonly turnImpl: (params: SubagentSpawnParams, message: string) => Promise<SubagentTurnResult>,
  ) {}

  async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
    this.spawned.push(params);
    return {
      id: params.id,
      kind: 'local',
      sendTurn: message => this.turnImpl(params, message),
      abort: () => {},
      dispose: () => {},
      onEvent: () => () => {},
    };
  }
}

let tmpDir: string;
let tmpCacheRoot: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-subagent-ws-'));
  tmpCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-subagent-cache-'));
  setRootPathMemoryOnly(tmpDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tmpCacheRoot, { recursive: true, force: true });
});

describe('subagent model resolution & tool capability filtering', () => {
  it('falls back to gemini-4-hydrogen when user checks no models', () => {
    expect(resolveSubagentModel(undefined, [])).toEqual(FALLBACK_SUBAGENT_MODEL);
    expect(resolveSubagentModel('gpt-6-luna', [])).toEqual(FALLBACK_SUBAGENT_MODEL);
  });

  it('picks parent-chosen model when allowed and falls back to first allowed otherwise', () => {
    const allowed = ['claude-fable-5-2', 'gpt-6-luna', 'gemini-4-helium'];
    expect(resolveSubagentModel('gpt-6-luna', allowed)).toMatchObject({ provider: 'openai', model: 'gpt-6-luna' });
    expect(resolveSubagentModel('claude-opus-5-5', allowed)).toMatchObject({ provider: 'anthropic', model: 'claude-fable-5-2' });
  });

  it('blocks UI & planning-mode tools for all subagents and blocks forking at maxDepth', () => {
    const allTools = Object.keys(TOOL_SCHEMAS);
    const childTools = computeAllowedSubagentTools(allTools, RUNTIME_CAPABILITIES.local, 1, 2);
    const grandTools = computeAllowedSubagentTools(allTools, RUNTIME_CAPABILITIES.local, 2, 2);
    const sshTools = computeAllowedSubagentTools(allTools, RUNTIME_CAPABILITIES.ssh, 1, 2);

    for (const blocked of ['open_file', 'invoke_summary', 'switch_project', 'git_commit_compose', 'enter_planning_mode', 'exit_planning_mode', 'draft_plan']) {
      expect(childTools).not.toContain(blocked);
      expect(grandTools).not.toContain(blocked);
    }

    // Local depth-1 child can fork and update tasks; depth-2 grandchild cannot fork.
    expect(childTools).toContain('fork_subagent');
    expect(childTools).toContain('set_plan_step');
    expect(childTools).toContain('append_plan_note');
    expect(grandTools).not.toContain('fork_subagent');
    expect(grandTools).not.toContain('message_subagent');
    expect(grandTools).not.toContain('wait_subagent');
    expect(grandTools).toContain('set_plan_step');

    // Planned SSH runtime: read + terminal only, no edit/write/fork.
    expect(sshTools).toContain('read_file');
    expect(sshTools).toContain('run_terminal_command');
    expect(sshTools).not.toContain('edit_file');
    expect(sshTools).not.toContain('write_file');
    expect(sshTools).not.toContain('fork_subagent');
  });

  it('enforces subagent tool blocks in executeAgentTool defense-in-depth', async () => {
    const fakeRes = { write: vi.fn(), locals: {} } as any;
    const r1 = await executeAgentTool('open_file', { path: 'a.ts', line: 1 }, fakeRes, { aborted: false }, 'c1', true, { isSubagent: true });
    expect(r1.error).toBe(true);
    const r2 = await executeAgentTool('enter_planning_mode', {}, fakeRes, { aborted: false }, 'c2', true, { isSubagent: true });
    expect(r2.error).toBe(true);
  });
});

describe('SubagentManager orchestration rules', () => {
  it('refuses forking when autoApproveAll is false', async () => {
    const registry = new SubagentRuntimeRegistry();
    registry.register(new FakeLocalRuntime(async () => ({ text: 'ok', history: [], uiMessages: [] })));
    const manager = new SubagentManager({
      rootConversationId: 'root-1',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 10, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: false },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
    });

    const res = await manager.forkSubagent('root-1', 0, { summary: 'Audit tests', task: 'Inspect test suite' });
    expect(res.error).toBe(true);
    expect(res.content).toMatch(/pre-approved|auto-approve/i);
    expect(manager.getSubagentCount()).toBe(0);
    manager.dispose();
  });

  it('supports parallel forking, wait_subagent, recursive grandchild, depth guard, max count, and parent-only messaging', async () => {
    const registry = new SubagentRuntimeRegistry();
    const fakeRuntime = new FakeLocalRuntime(async (params, message) => {
      if (params.summary === 'Child A' && message.includes('spawn grandchild')) {
        const g1 = await params.onRpc('fork_subagent', { summary: 'Grandchild 1', task: 'Check leaf', wait: true });
        return {
          text: `Child A done. Grandchild result: ${g1.preview}`,
          history: [{ role: 'user', content: message }, { role: 'assistant', content: 'Child A done' }],
          uiMessages: [{ id: 'u1', role: 'user', content: message, timestamp: 1 }],
        };
      }
      if (params.summary === 'Grandchild 1') {
        // Attempting depth 3 must fail
        const tooDeep = await params.onRpc('fork_subagent', { summary: 'Great-grandchild', task: 'Too deep' });
        return {
          text: `Grandchild saw depth guard error=${tooDeep.error}`,
          history: [{ role: 'user', content: message }, { role: 'assistant', content: 'Grandchild done' }],
          uiMessages: [],
        };
      }
      await new Promise(r => setTimeout(r, 15));
      return {
        text: `Reply from ${params.summary} (${params.model}): ${message}`,
        history: [{ role: 'user', content: message }, { role: 'assistant', content: `Reply from ${params.summary}` }],
        uiMessages: [{ id: 'u1', role: 'user', content: message, timestamp: 1 }],
      };
    });
    registry.register(fakeRuntime);

    const manager = new SubagentManager({
      rootConversationId: 'root-tree',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 3, allowedModels: ['gpt-6-luna', 'gemini-4-helium'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
    });

    // Fork two in parallel (wait: false)
    const f1 = await manager.forkSubagent('root-tree', 0, { summary: 'Child A', task: 'Please spawn grandchild', model: 'gpt-6-luna', wait: false });
    const f2 = await manager.forkSubagent('root-tree', 0, { summary: 'Child B', task: 'Inspect utils', model: 'gemini-4-helium', wait: false });
    expect(f1.error).toBe(false);
    expect(f2.error).toBe(false);
    const idA = JSON.parse(f1.content).subagentId as string;
    const idB = JSON.parse(f2.content).subagentId as string;

    // Wait for all direct children of root
    const waited = await manager.waitSubagent('root-tree', {});
    expect(waited.error).toBe(false);
    const results = JSON.parse(waited.content).results as Array<{ subagentId: string; response: string }>;
    expect(results).toHaveLength(2);

    // Grandchild was spawned (total 3 = maxSubagents), and depth-3 attempt inside grandchild failed
    expect(manager.getSubagentCount()).toBe(3);
    const grandchildSpawn = fakeRuntime.spawned.find(s => s.summary === 'Grandchild 1')!;
    expect(grandchildSpawn).toBeTruthy();
    expect(grandchildSpawn.depth).toBe(2);
    expect(grandchildSpawn.allowedTools).not.toContain('fork_subagent');

    const persistedGrand = readConversation(tmpDir, grandchildSpawn.id, tmpCacheRoot);
    expect(persistedGrand?.parentId).toBe(idA);
    expect(persistedGrand?.rootId).toBe('root-tree');
    expect(persistedGrand?.depth).toBe(2);

    // Max subagents cap (3) blocks 4th subagent
    const capped = await manager.forkSubagent('root-tree', 0, { summary: 'Child C', task: 'Over limit' });
    expect(capped.error).toBe(true);
    expect(capped.content).toMatch(/maximum limit of 3/i);

    // Communication boundary: root CANNOT directly message grandchild (only Child A can)
    const denied = await manager.messageSubagent('root-tree', { subagent_id: grandchildSpawn.id, message: 'hi' });
    expect(denied.error).toBe(true);
    expect(denied.content).toMatch(/only the direct parent/i);

    // Root CAN message its direct child B
    const followUp = await manager.messageSubagent('root-tree', { subagent_id: idB, message: 'One more check' });
    expect(followUp.error).toBe(false);
    expect(JSON.parse(followUp.content).response).toContain('One more check');

    // Planned SSH runtime returns clean error without consuming a slot or writing files
    const sshAttempt = await manager.forkSubagent('root-tree', 0, { summary: 'SSH box', task: 'Check nginx', runtime: 'ssh' });
    expect(sshAttempt.error).toBe(true);

    manager.dispose();
  });

  it('records signed task updates when a subagent calls set_plan_step and reports them to parent', async () => {
    const prevHome = process.env.HOME;
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-home-'));
    process.env.HOME = tempHome;
    try {
      // Create an approved plan in tmpDir first
      planningTool(tmpDir, 'enter_planning_mode', {});
      planningTool(tmpDir, 'draft_plan', { summary: 'Test plan', steps: [{ description: 'Step one' }] });
      planningTool(tmpDir, 'exit_planning_mode', {});

      const planUpdates: unknown[] = [];
      const registry = new SubagentRuntimeRegistry();
      registry.register(new FakeLocalRuntime(async params => {
        const stepRes = await params.onRpc('set_plan_step', { step: 1, checked: true });
        expect(stepRes.error).toBe(false);
        return {
          text: `Completed step 1 (signed by ${params.summary})`,
          history: [{ role: 'user', content: 'do step 1' }, { role: 'assistant', content: 'done' }],
          uiMessages: [],
        };
      }));

      const manager = new SubagentManager({
        rootConversationId: 'root-plan',
        workspacePath: tmpDir,
        config: { maxDepth: 2, maxSubagents: 10, allowedModels: [], autoApproveAll: true },
        allToolNames: Object.keys(TOOL_SCHEMAS),
        redactSecrets: true,
        registry,
        cacheRoot: tmpCacheRoot,
        onPlanUpdated: plan => planUpdates.push(plan),
      });

      const res = await manager.forkSubagent('root-plan', 0, { summary: 'Implement step one', task: 'Complete step 1' });
      expect(res.error).toBe(false);
      const parsed = JSON.parse(res.content);
      expect(parsed.model).toBe('gemini-4-hydrogen');
      expect(parsed.taskUpdates).toHaveLength(1);
      expect(parsed.taskUpdates[0].tool).toBe('set_plan_step');
      expect(parsed.taskUpdates[0].step).toBe(1);
      expect(parsed.taskUpdates[0].signature).toContain('Implement step one');
      expect(planUpdates).toHaveLength(1);
      manager.dispose();
    } finally {
      process.env.HOME = prevHome;
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('spawns a real OS child process via LocalProcessSubagentRuntime and cleans up', async () => {
    const runtime = new LocalProcessSubagentRuntime();
    const handle = await runtime.spawn({
      id: 'sub-proc-smoke',
      parentId: 'root-1',
      rootId: 'root-1',
      depth: 1,
      summary: 'Process smoke test',
      workspacePath: tmpDir,
      provider: 'google',
      model: 'gemini-4-hydrogen',
      systemPrompt: 'Test',
      allowedTools: ['read_file'],
      redactSecrets: true,
      onRpc: async () => ({ content: 'ok', preview: 'ok', error: false }),
    });
    expect(handle.id).toBe('sub-proc-smoke');
    expect(handle.kind).toBe('local');
    handle.dispose();
  }, 15_000);

  it('stops running subagents and prevents recreating deleted conversation files on delete / clear all', async () => {
    let resolveTurn!: (res: SubagentTurnResult) => void;
    const aborted = vi.fn();
    const disposed = vi.fn();

    const registry = new SubagentRuntimeRegistry();
    registry.register({
      kind: 'local',
      capabilities: RUNTIME_CAPABILITIES.local,
      async spawn(params) {
        return {
          id: params.id,
          kind: 'local',
          sendTurn: () => new Promise<SubagentTurnResult>(resolve => { resolveTurn = resolve; }),
          abort: aborted,
          dispose: disposed,
          onEvent: () => () => {},
        };
      },
    });

    const manager = new SubagentManager({
      rootConversationId: 'root-del',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 10, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
    });

    const forked = await manager.forkSubagent('root-del', 0, {
      summary: 'Long running worker',
      task: 'Do slow work',
      wait: false,
    });
    expect(forked.error).toBe(false);
    const subId = JSON.parse(forked.content).subagentId as string;
    expect(readConversation(tmpDir, subId, tmpCacheRoot)).not.toBeNull();

    // Delete the root conversation while the subagent is still running
    cancelSubagentsForConversation(tmpDir, 'root-del');
    deleteConversationWithDescendants(tmpDir, 'root-del', tmpCacheRoot);

    expect(aborted).toHaveBeenCalled();
    expect(disposed).toHaveBeenCalled();
    expect(readConversation(tmpDir, subId, tmpCacheRoot)).toBeNull();

    // Even if the in-flight turn resolves late, it must NOT recreate the deleted file
    resolveTurn({
      text: 'late result',
      history: [{ role: 'user', content: 'Do slow work' }, { role: 'assistant', content: 'late result' }],
      uiMessages: [],
    });
    await new Promise(r => setTimeout(r, 20));
    expect(readConversation(tmpDir, subId, tmpCacheRoot)).toBeNull();

    // Also verify cancelAllSubagentsForWorkspace suppresses persistence
    const aborted2 = vi.fn();
    const manager2 = new SubagentManager({
      rootConversationId: 'root-clear',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 10, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry: (() => {
        const r = new SubagentRuntimeRegistry();
        r.register({
          kind: 'local',
          capabilities: RUNTIME_CAPABILITIES.local,
          async spawn(params) {
            return {
              id: params.id,
              kind: 'local',
              sendTurn: () => new Promise<SubagentTurnResult>(resolve => { resolveTurn = resolve; }),
              abort: aborted2,
              dispose: () => {},
              onEvent: () => () => {},
            };
          },
        });
        return r;
      })(),
      cacheRoot: tmpCacheRoot,
    });

    const forked2 = await manager2.forkSubagent('root-clear', 0, { summary: 'Worker 2', task: 'Work', wait: false });
    const subId2 = JSON.parse(forked2.content).subagentId as string;
    cancelAllSubagentsForWorkspace(tmpDir);
    deleteConversationWithDescendants(tmpDir, subId2, tmpCacheRoot);
    expect(aborted2).toHaveBeenCalled();
    resolveTurn({ text: 'late 2', history: [], uiMessages: [] });
    await new Promise(r => setTimeout(r, 20));
    expect(readConversation(tmpDir, subId2, tmpCacheRoot)).toBeNull();
  });

  it('resurrects an old subagent in a fresh subprocess across turns/restarts with prior context without consuming quota', async () => {
    // Turn 1: fork 1 subagent with maxSubagents=1, then dispose manager (kills subprocess)
    const runtime1 = new FakeLocalRuntime(async (params, message) => ({
      text: `Turn 1 answer (${params.model})`,
      history: [...(params.initialHistory ?? []), { role: 'user', content: message }, { role: 'assistant', content: `Turn 1 answer (${params.model})` }],
      uiMessages: [
        ...(params.initialUiMessages ?? []),
        { id: 'u1', role: 'user', content: message, timestamp: 1 },
        { id: 'a1', role: 'assistant', blocks: [{ type: 'text', content: 'Turn 1 answer' }], isStreaming: false, timestamp: 2 },
      ],
    }));
    const reg1 = new SubagentRuntimeRegistry();
    reg1.register(runtime1);

    const manager1 = new SubagentManager({
      rootConversationId: 'root-resurrect',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 1, allowedModels: ['gemini-4-hydrogen', 'gpt-6-luna'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry: reg1,
      cacheRoot: tmpCacheRoot,
    });

    const forked = await manager1.forkSubagent('root-resurrect', 0, {
      summary: 'Auth reviewer',
      task: 'Inspect auth.ts',
      relevant_files: ['src/auth.ts'],
      model: 'gemini-4-hydrogen',
    });
    expect(forked.error).toBe(false);
    const subId = JSON.parse(forked.content).subagentId as string;
    manager1.dispose();

    // Turn 2: brand new SubagentManager hydrates from disk (old subprocess is dead)
    const runtime2 = new FakeLocalRuntime(async (params, message) => ({
      text: `Turn 2 answer with ${params.initialHistory?.length ?? 0} prior msgs (${params.model})`,
      history: [
        ...(params.initialHistory ?? []),
        { role: 'user', content: message },
        { role: 'assistant', content: 'Turn 2 answer' },
      ],
      uiMessages: [
        ...(params.initialUiMessages ?? []),
        { id: 'u2', role: 'user', content: message, timestamp: 3 },
        { id: 'a2', role: 'assistant', blocks: [{ type: 'text', content: 'Turn 2 answer' }], isStreaming: false, timestamp: 4 },
      ],
    }));
    const reg2 = new SubagentRuntimeRegistry();
    reg2.register(runtime2);

    const config2 = { maxDepth: 2, maxSubagents: 1, allowedModels: ['gemini-4-hydrogen', 'gpt-6-luna'], autoApproveAll: true };
    const manager2 = new SubagentManager({
      rootConversationId: 'root-resurrect',
      workspacePath: tmpDir,
      config: config2,
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry: reg2,
      cacheRoot: tmpCacheRoot,
    });

    // Parent prompt guidance and list_subagents expose the hydrated subagent and quota
    const existing = manager2.getDirectChildrenSummaries('root-resurrect');
    expect(existing).toHaveLength(1);
    expect(existing[0]).toMatchObject({ id: subId, summary: 'Auth reviewer', isLiveProcess: false, turns: 1 });
    const prompt = buildParentSubagentGuidance(config2, 0, existing, manager2.getSubagentCount());
    expect(prompt).toContain(subId);
    expect(prompt).toContain('1/1');
    expect(prompt).toContain('resurrect');

    const listed = manager2.listSubagents('root-resurrect');
    expect(listed.error).toBe(false);
    const listedBody = JSON.parse(listed.content);
    expect(listedBody.quota).toEqual({ used: 1, max: 1, remaining: 0 });
    expect(listedBody.subagents[0].id).toBe(subId);

    // Forking a NEW subagent is blocked at 1/1 quota, guiding parent to reuse via message_subagent
    const blockedFork = await manager2.forkSubagent('root-resurrect', 0, { summary: 'Second one', task: 'New task' });
    expect(blockedFork.error).toBe(true);
    expect(blockedFork.content).toContain('message_subagent');

    // Resurrecting the existing subagent succeeds even at 1/1 quota, reuses prior history, and accepts optional model switch
    const resurrected = await manager2.messageSubagent('root-resurrect', {
      subagent_id: subId,
      message: 'Also check refresh tokens',
      model: 'gpt-6-luna',
    });
    expect(resurrected.error).toBe(false);
    const parsedRes = JSON.parse(resurrected.content);
    expect(parsedRes.resurrected).toBe(true);
    expect(parsedRes.model).toBe('gpt-6-luna');
    expect(parsedRes.response).toContain('2 prior msgs');
    expect(runtime2.spawned).toHaveLength(1);
    expect(runtime2.spawned[0].initialHistory).toHaveLength(2);
    expect(runtime2.spawned[0].initialUiMessages).toHaveLength(2);
    expect(manager2.getSubagentCount()).toBe(1);

    const persisted = readConversation(tmpDir, subId, tmpCacheRoot);
    expect(persisted?.history).toHaveLength(4);
    expect(persisted?.uiMessages).toHaveLength(4);
    expect(persisted?.model).toBe('gpt-6-luna');
    manager2.dispose();

    // Resurrecting when autoApproveAll is turned off must be refused
    const manager3 = new SubagentManager({
      rootConversationId: 'root-resurrect',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 1, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: false },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry: reg2,
      cacheRoot: tmpCacheRoot,
    });
    const refused = await manager3.messageSubagent('root-resurrect', { subagent_id: subId, message: 'hi' });
    expect(refused.error).toBe(true);
    expect(refused.content).toMatch(/pre-approved|auto-approve/i);
    manager3.dispose();
  });

  it('normalizes role alternation when resurrecting a subagent whose previous turn aborted before replying', () => {
    const afterAborted = appendUserTurnWithAlternation(
      [{ role: 'user', content: 'First task that aborted' }],
      'Please retry',
    );
    expect(afterAborted).toHaveLength(3);
    expect(afterAborted.map(m => m.role)).toEqual(['user', 'assistant', 'user']);

    const normal = appendUserTurnWithAlternation(
      [
        { role: 'user', content: 'First task' },
        { role: 'assistant', content: 'First answer' },
      ],
      'Follow-up',
    );
    expect(normal).toHaveLength(3);
    expect(normal.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('kills and never orphans a worker if conversation is deleted while spawn() is still in flight', async () => {
    let resolveSpawn!: (handle: SubagentHandle) => void;
    const aborted = vi.fn();
    const disposed = vi.fn();
    const registry = new SubagentRuntimeRegistry();
    registry.register({
      kind: 'local',
      capabilities: RUNTIME_CAPABILITIES.local,
      spawn: () => new Promise<SubagentHandle>(resolve => { resolveSpawn = resolve; }),
    });

    const manager = new SubagentManager({
      rootConversationId: 'root-mid-spawn',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 10, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
    });

    // Start forking (blocks inside runtime.spawn)
    const forkPromise = manager.forkSubagent('root-mid-spawn', 0, {
      summary: 'Slow startup worker',
      task: 'Work',
      wait: false,
    });

    // Delete the root conversation BEFORE runtime.spawn finishes
    cancelSubagentsForConversation(tmpDir, 'root-mid-spawn');

    // Now runtime.spawn finally resolves — manager MUST immediately abort + dispose it
    resolveSpawn({
      id: 'sub-orphan-check',
      kind: 'local',
      sendTurn: vi.fn(),
      abort: aborted,
      dispose: disposed,
      onEvent: () => () => {},
    });

    const res = await forkPromise;
    expect(res.error).toBe(true);
    expect(aborted).toHaveBeenCalled();
    expect(disposed).toHaveBeenCalled();
  });

  it('caches in-flight spawn promise so concurrent resurrection of the same subagent spawns only one worker', async () => {
    // Persist an existing stopped subagent first
    const initRuntime = new FakeLocalRuntime(async (_p, msg) => ({
      text: 'Initial reply',
      history: [{ role: 'user', content: msg }, { role: 'assistant', content: 'Initial reply' }],
      uiMessages: [],
    }));
    const regInit = new SubagentRuntimeRegistry();
    regInit.register(initRuntime);
    const mInit = new SubagentManager({
      rootConversationId: 'root-concurrent',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 5, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry: regInit,
      cacheRoot: tmpCacheRoot,
    });
    const forked = await mInit.forkSubagent('root-concurrent', 0, { summary: 'Shared worker', task: 'Start' });
    const subId = JSON.parse(forked.content).subagentId as string;
    mInit.dispose();

    // New manager with slow spawn: fire two concurrent message_subagent calls for the same subId
    let spawnCount = 0;
    const seenMessages: string[] = [];
    const reg2 = new SubagentRuntimeRegistry();
    reg2.register({
      kind: 'local',
      capabilities: RUNTIME_CAPABILITIES.local,
      async spawn(params) {
        spawnCount += 1;
        await new Promise(r => setTimeout(r, 30));
        return {
          id: params.id,
          kind: 'local',
          async sendTurn(message) {
            seenMessages.push(message);
            await new Promise(r => setTimeout(r, 15));
            return {
              text: `Handled: ${message}`,
              history: [...(params.initialHistory ?? []), { role: 'user', content: message }, { role: 'assistant', content: `Handled: ${message}` }],
              uiMessages: [],
            };
          },
          abort: () => {},
          dispose: () => {},
          onEvent: () => () => {},
        };
      },
    });

    const m2 = new SubagentManager({
      rootConversationId: 'root-concurrent',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 5, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry: reg2,
      cacheRoot: tmpCacheRoot,
    });

    const [r1, r2] = await Promise.all([
      m2.messageSubagent('root-concurrent', { subagent_id: subId, message: 'First follow-up' }),
      m2.messageSubagent('root-concurrent', { subagent_id: subId, message: 'Second follow-up' }),
    ]);

    expect(spawnCount).toBe(1);
    expect(r1.error).toBe(false);
    expect(r2.error).toBe(false);
    expect(seenMessages).toEqual(['First follow-up', 'Second follow-up']);
    m2.dispose();
  });

  it('preserves structured tool calls and results in history when resurrecting subagents', () => {
    const blocks = [
      {
        type: 'tool' as const,
        id: 't1',
        name: 'read_file',
        input: { path: 'src/auth.ts', start_line: 1, end_line: 20 },
        result: 'export function verifyToken() {}',
        error: false,
        pending: false,
      },
      { type: 'text' as const, content: 'Verified auth.ts exports verifyToken.' },
    ];
    const formatted = formatAssistantTurnWithTools('Verified auth.ts exports verifyToken.', blocks);
    expect(formatted).toContain('<tool_history>');
    expect(formatted).toContain('read_file');
    expect(formatted).toContain('src/auth.ts');
    expect(formatted).toContain('verifyToken');
    expect(formatted).toContain('Verified auth.ts exports verifyToken.');

    // Legacy record whose history lacks <tool_history> gets enriched from uiMessages on hydration
    const hydrated = hydrateHistoryWithUiTools(
      [
        { role: 'user', content: 'Check auth' },
        { role: 'assistant', content: 'Verified auth.ts exports verifyToken.' },
      ],
      [
        { id: 'u1', role: 'user', content: 'Check auth', timestamp: 1 },
        { id: 'a1', role: 'assistant', blocks, isStreaming: false, timestamp: 2 },
      ],
    );
    expect(hydrated[1].content).toContain('<tool_history>');
    expect(hydrated[1].content).toContain('read_file');
  });

  it('aborts running background subagents when parent enters planning mode, blocks new forks/messages, and allows resurrection after exiting', async () => {
    const prevHome = process.env.HOME;
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-plan-iso-'));
    process.env.HOME = tempHome;
    try {
      const aborted = vi.fn();
      const disposed = vi.fn();
      let spawnCount = 0;

      const registry = new SubagentRuntimeRegistry();
      registry.register({
        kind: 'local',
        capabilities: RUNTIME_CAPABILITIES.local,
        async spawn(params) {
          spawnCount += 1;
          const isResurrected = spawnCount > 1;
          return {
            id: params.id,
            kind: 'local',
            sendTurn: msg => isResurrected
              ? Promise.resolve({
                text: `Resumed after planning: ${msg}`,
                history: [...(params.initialHistory ?? []), { role: 'user', content: msg }, { role: 'assistant', content: 'Resumed' }],
                uiMessages: [],
              })
              : new Promise<SubagentTurnResult>(() => { /* still running in background */ }),
            abort: aborted,
            dispose: disposed,
            onEvent: () => () => {},
          };
        },
      });

      const manager = new SubagentManager({
        rootConversationId: 'root-plan-iso',
        workspacePath: tmpDir,
        config: { maxDepth: 2, maxSubagents: 5, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
        allToolNames: Object.keys(TOOL_SCHEMAS),
        redactSecrets: true,
        registry,
        cacheRoot: tmpCacheRoot,
      });

      // Fork a background subagent while NOT in planning mode
      const bg = await manager.forkSubagent('root-plan-iso', 0, {
        summary: 'Background editor',
        task: 'Edit files in background',
        wait: false,
      });
      expect(bg.error).toBe(false);
      const subId = JSON.parse(bg.content).subagentId as string;
      expect(manager.getRecord(subId)?.status).toBe('running');

      // Parent enters planning mode -> running background subagent MUST be aborted & disposed immediately
      expect(planningTool(tmpDir, 'enter_planning_mode', {})?.error).toBe(false);
      expect(aborted).toHaveBeenCalledTimes(1);
      expect(disposed).toHaveBeenCalledTimes(1);
      expect(manager.getRecord(subId)?.status).toBe('aborted');

      // Attempting to fork or message a subagent during planning mode is refused
      const forkDuringPlan = await manager.forkSubagent('root-plan-iso', 0, { summary: 'Blocked', task: 'No' });
      expect(forkDuringPlan.error).toBe(true);
      expect(forkDuringPlan.content).toMatch(/planning mode/i);

      const msgDuringPlan = await manager.messageSubagent('root-plan-iso', { subagent_id: subId, message: 'Continue' });
      expect(msgDuringPlan.error).toBe(true);
      expect(msgDuringPlan.content).toMatch(/planning mode/i);

      // Exit planning mode -> subagent can now be resurrected cleanly without losing quota
      expect(planningTool(tmpDir, 'draft_plan', { summary: 'Plan', steps: [{ description: 'Step 1' }] })?.error).toBe(false);
      expect(planningTool(tmpDir, 'exit_planning_mode', {})?.error).toBe(false);

      const resumed = await manager.messageSubagent('root-plan-iso', { subagent_id: subId, message: 'Proceed now' });
      expect(resumed.error).toBe(false);
      expect(JSON.parse(resumed.content).response).toContain('Proceed now');
      expect(manager.getSubagentCount()).toBe(1);
      manager.dispose();
    } finally {
      process.env.HOME = prevHome;
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

describe('subagent delegation levels (0-5)', () => {
  it('normalizes and clamps delegation levels safely', () => {
    expect(normalizeDelegationLevel(undefined)).toBe(DEFAULT_SUBAGENT_DELEGATION_LEVEL);
    expect(normalizeDelegationLevel(NaN)).toBe(DEFAULT_SUBAGENT_DELEGATION_LEVEL);
    expect(normalizeDelegationLevel(-3)).toBe(0);
    expect(normalizeDelegationLevel(9)).toBe(5);
    expect(normalizeDelegationLevel(2.9)).toBe(2);
    expect(normalizeDelegationLevel(0)).toBe(0);
    expect(normalizeDelegationLevel(5)).toBe(5);
  });

  it('enforces read-only and non-editing tool limits at levels 1 and 2 while allowing full edits at levels 3-5', () => {
    const allTools = Object.keys(TOOL_SCHEMAS);

    const lvl1 = computeAllowedSubagentTools(allTools, RUNTIME_CAPABILITIES.local, 1, 2, 1);
    expect(lvl1).toContain('read_file');
    expect(lvl1).toContain('search_files');
    expect(lvl1).toContain('list_directory');
    expect(lvl1).not.toContain('edit_file');
    expect(lvl1).not.toContain('write_file');
    expect(lvl1).not.toContain('git_commit');
    expect(lvl1).not.toContain('git_sync');
    expect(lvl1).not.toContain('set_plan_step');
    expect(lvl1).not.toContain('append_plan_note');

    const lvl2 = computeAllowedSubagentTools(allTools, RUNTIME_CAPABILITIES.local, 1, 2, 2);
    expect(lvl2).toContain('read_file');
    expect(lvl2).toContain('run_terminal_command');
    expect(lvl2).toContain('append_plan_note');
    expect(lvl2).not.toContain('edit_file');
    expect(lvl2).not.toContain('write_file');
    expect(lvl2).not.toContain('git_commit');
    expect(lvl2).not.toContain('git_sync');
    expect(lvl2).not.toContain('set_plan_step');

    for (const level of [0, 3, 4, 5] as SubagentDelegationLevel[]) {
      const tools = computeAllowedSubagentTools(allTools, RUNTIME_CAPABILITIES.local, 1, 2, level);
      expect(tools).toContain('edit_file');
      expect(tools).toContain('write_file');
      expect(tools).toContain('run_terminal_command');
      expect(tools).toContain('set_plan_step');
    }
  });

  it('tailors parent and child system prompt guidance for each delegation level 0-5', () => {
    const baseConfig = {
      maxDepth: 2,
      maxSubagents: 10,
      allowedModels: ['gemini-4-hydrogen'],
      autoApproveAll: true,
    };

    expect(buildParentSubagentGuidance({ ...baseConfig, delegationLevel: 0 }, 0)).toMatch(/Level 0.*Do NOT fork subagents/i);
    expect(buildParentSubagentGuidance({ ...baseConfig, delegationLevel: 1 }, 0)).toMatch(/Level 1.*ONLY for read-only/i);
    expect(buildParentSubagentGuidance({ ...baseConfig, delegationLevel: 2 }, 0)).toMatch(/Level 2.*terminal-driven/i);
    expect(buildParentSubagentGuidance({ ...baseConfig, delegationLevel: 3 }, 0)).toMatch(/Level 3.*shared plan/i);
    expect(buildParentSubagentGuidance({ ...baseConfig, delegationLevel: 4 }, 0)).toMatch(/Level 4.*ambiguous tasks/i);
    expect(buildParentSubagentGuidance({ ...baseConfig, delegationLevel: 5 }, 0, [], 2)).toMatch(/Level 5.*2\/10/i);

    const childLvl1 = buildSubagentSystemPrompt({
      id: 'sub-1',
      summary: 'Docs researcher',
      depth: 1,
      maxDepth: 2,
      maxSubagents: 10,
      delegationLevel: 1,
      runtime: 'local',
      workspacePath: tmpDir,
      forkContext: { task: 'Check docs' },
      allowedModels: ['gemini-4-hydrogen'],
    });
    expect(childLvl1).toContain('Delegation level 1');
    expect(childLvl1).toContain('Level 1');

    const childLvl5 = buildSubagentSystemPrompt({
      id: 'sub-5',
      summary: 'Autonomous worker',
      depth: 1,
      maxDepth: 2,
      maxSubagents: 10,
      delegationLevel: 5,
      runtime: 'local',
      workspacePath: tmpDir,
      forkContext: { task: 'Solve end-to-end' },
      allowedModels: ['gemini-4-hydrogen'],
    });
    expect(childLvl5).toContain('Delegation level 5');
    expect(childLvl5).toContain('collide');
  });

  it('propagates delegationLevel from SubagentManager into spawned subagent tools and prompt', async () => {
    const registry = new SubagentRuntimeRegistry();
    const runtime = new FakeLocalRuntime(async () => ({
      text: 'Read-only findings',
      history: [{ role: 'user', content: 'Explore' }, { role: 'assistant', content: 'Read-only findings' }],
      uiMessages: [],
    }));
    registry.register(runtime);

    const manager = new SubagentManager({
      rootConversationId: 'root-lvl1',
      workspacePath: tmpDir,
      config: { delegationLevel: 1, maxDepth: 2, maxSubagents: 5, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
    });

    const res = await manager.forkSubagent('root-lvl1', 0, { summary: 'Explore auth', task: 'Read auth files' });
    expect(res.error).toBe(false);
    expect(runtime.spawned).toHaveLength(1);
    expect(runtime.spawned[0].allowedTools).not.toContain('edit_file');
    expect(runtime.spawned[0].allowedTools).not.toContain('write_file');
    expect(runtime.spawned[0].systemPrompt).toContain('Delegation level 1');
    manager.dispose();
  });
});

