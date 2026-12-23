import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TOOL_SCHEMAS } from '../src/services/fileTools';
import { parseConversationRecord, readConversation } from '../src/services/conversationStore';
import { setRootPathMemoryOnly } from '../src/state';
import { SubagentManager } from '../src/services/subagents/subagentManager';
import { SubagentRuntimeRegistry } from '../src/services/subagents/runtimeRegistry';
import { buildParentSubagentGuidance } from '../src/services/subagents/subagentPrompt';
import {
  RUNTIME_CAPABILITIES,
  modelSophistication,
  pickModelForSophistication,
  resolveAntigravityGeminiModel,
  resolveClaudeCodeModel,
  roleDelegationLevel,
  sanitizeSubagentRoles,
  type SubagentConfig,
  type SubagentHandle,
  type SubagentRole,
  type SubagentRuntime,
  type SubagentSpawnParams,
  type SubagentTurnResult,
} from '../src/services/subagents/types';

class FakeLocalRuntime implements SubagentRuntime {
  readonly kind = 'local' as const;
  readonly capabilities = RUNTIME_CAPABILITIES.local;
  readonly spawned: SubagentSpawnParams[] = [];

  async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
    this.spawned.push(params);
    return {
      id: params.id,
      kind: 'local',
      sendTurn: async (message: string): Promise<SubagentTurnResult> => ({
        text: 'done',
        history: [...(params.initialHistory ?? []), { role: 'user', content: message }, { role: 'assistant', content: 'done' }],
        uiMessages: [],
      }),
      abort: () => {},
      dispose: () => {},
      onEvent: () => () => {},
    };
  }
}

const REVIEWER: SubagentRole = {
  id: 'code-reviewer',
  title: 'Code Reviewer',
  description: 'Reviews a diff for bugs. Not for redesigns.',
  instruction: 'SECRET-REVIEW-INSTRUCTION: report only verified bugs.',
  sophistication: 'advanced',
  readOnly: true,
};
const REFACTORER: SubagentRole = {
  id: 'refactoring',
  title: 'Refactoring Subagent',
  description: 'Restructures code without changing behavior.',
  instruction: 'SECRET-REFACTOR-INSTRUCTION: keep behavior identical.',
  sophistication: 'standard',
  readOnly: false,
};

const ALLOWED = ['gemini-4-hydrogen', 'gemini-4-helium', 'gemini-4-neon', 'claude-sonnet-5-6', 'claude-opus-5-5'];

let tmpDir: string;
let tmpCacheRoot: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-roles-ws-'));
  tmpCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-roles-cache-'));
  setRootPathMemoryOnly(tmpDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tmpCacheRoot, { recursive: true, force: true });
});

function makeManager(config: Partial<SubagentConfig>, runtime = new FakeLocalRuntime()) {
  const registry = new SubagentRuntimeRegistry();
  registry.register(runtime);
  const manager = new SubagentManager({
    rootConversationId: 'root-roles',
    workspacePath: tmpDir,
    config: {
      delegationLevel: 4,
      maxDepth: 2,
      maxSubagents: 5,
      allowedModels: ALLOWED,
      autoApproveAll: true,
      roles: [REVIEWER, REFACTORER],
      ...config,
    },
    allToolNames: Object.keys(TOOL_SCHEMAS),
    redactSecrets: true,
    registry,
    cacheRoot: tmpCacheRoot,
  });
  return { manager, runtime };
}

describe('subagent roles', () => {
  it('maps models to sophistication tiers and picks the nearest tier, preferring the more capable on a tie', () => {
    expect(modelSophistication('claude-opus-5-5')).toBe('advanced');
    expect(modelSophistication('claude-fable-5-2')).toBe('advanced');
    expect(modelSophistication('claude-sonnet-5-6')).toBe('standard');
    expect(modelSophistication('gemini-4-hydrogen')).toBe('basic');
    expect(modelSophistication('gemini-4-neon')).toBe('advanced');
    expect(modelSophistication('gpt-6-luna')).toBe('basic');
    expect(modelSophistication('mystery-model')).toBe('standard');

    const spec = (model: string) => ({ provider: 'google' as const, model, label: model });
    expect(pickModelForSophistication([spec('gemini-4-hydrogen'), spec('gemini-4-neon')], 'advanced')?.model).toBe('gemini-4-neon');
    // No standard model: basic and advanced are equally near, so the more capable one wins.
    expect(pickModelForSophistication([spec('gemini-4-hydrogen'), spec('gemini-4-neon')], 'standard')?.model).toBe('gemini-4-neon');
    expect(pickModelForSophistication([spec('gemini-4-hydrogen')], 'advanced')?.model).toBe('gemini-4-hydrogen');
    expect(pickModelForSophistication([], 'basic')).toBeNull();

    // CLI pools: an explicitly requested approved model still wins over the tier.
    expect(resolveClaudeCodeModel(undefined, ALLOWED, 'advanced')?.model).toBe('claude-opus-5-5');
    expect(resolveClaudeCodeModel(undefined, ALLOWED, 'basic')?.model).toBe('claude-sonnet-5-6');
    expect(resolveClaudeCodeModel('claude-sonnet-5-6', ALLOWED, 'advanced')?.model).toBe('claude-sonnet-5-6');
    expect(resolveAntigravityGeminiModel(undefined, ALLOWED, 'standard').model).toBe('gemini-4-helium');
    expect(resolveAntigravityGeminiModel(undefined, ALLOWED).model).toBe('gemini-4-hydrogen');
  });

  it('sanitizes untrusted role lists and caps read-only roles at level-2 tool limits', () => {
    const roles = sanitizeSubagentRoles([
      REVIEWER,
      { ...REVIEWER, title: 'Duplicate ID' },
      { ...REFACTORER, instruction: '   ' },
      { ...REFACTORER, id: 'Bad ID!' },
      { ...REFACTORER, id: 'tester', sophistication: 'genius' },
      { ...REFACTORER, id: 'tester', readOnly: 'yes' },
      { ...REFACTORER, id: 'writer', title: '  Test Writer  ' },
      'not a role',
    ]);
    expect(roles.map(r => r.id)).toEqual(['code-reviewer', 'writer']);
    expect(roles[1].title).toBe('Test Writer');
    expect(sanitizeSubagentRoles('nope')).toEqual([]);
    expect(sanitizeSubagentRoles(Array.from({ length: 30 }, (_, i) => ({ ...REVIEWER, id: `r${i}` })))).toHaveLength(20);

    expect(roleDelegationLevel(5, REVIEWER)).toBe(2);
    expect(roleDelegationLevel(0, REVIEWER)).toBe(2);
    expect(roleDelegationLevel(1, REVIEWER)).toBe(1);
    expect(roleDelegationLevel(4, REFACTORER)).toBe(4);
    expect(roleDelegationLevel(4, undefined)).toBe(4);
  });

  it('shows the parent only role titles and briefs, and hides edit roles at read-only delegation levels', () => {
    const base = { maxDepth: 2, maxSubagents: 5, allowedModels: ALLOWED, autoApproveAll: true, roles: [REVIEWER, REFACTORER] };
    const level4 = buildParentSubagentGuidance({ ...base, delegationLevel: 4 }, 0);
    expect(level4).toContain('`code-reviewer` — Code Reviewer (read-only, advanced): Reviews a diff for bugs.');
    expect(level4).toContain('`refactoring` — Refactoring Subagent (can edit, standard)');
    expect(level4).not.toContain('SECRET-REVIEW-INSTRUCTION');
    expect(level4).not.toContain('SECRET-REFACTOR-INSTRUCTION');
    expect(level4).toMatch(/If no role clearly fits the subtask, fork without one/);

    const level2 = buildParentSubagentGuidance({ ...base, delegationLevel: 2 }, 0);
    expect(level2).toContain('`code-reviewer`');
    expect(level2).not.toContain('`refactoring`');

    expect(buildParentSubagentGuidance({ ...base, roles: [] }, 0)).not.toContain('**Roles (optional):**');
  });

  it('forks a read-only role with its instruction, tier-picked model, level-2 tools, and a stored role copy', async () => {
    const { manager, runtime } = makeManager({});
    const res = await manager.forkSubagent('root-roles', 0, { summary: 'Review diff', task: 'Review the diff', role: 'code-reviewer' });
    expect(res.error).toBe(false);
    const payload = JSON.parse(res.content);
    expect(payload.role).toBe('code-reviewer');
    expect(payload.model).toBe('gemini-4-neon');

    const spawned = runtime.spawned[0];
    expect(spawned.model).toBe('gemini-4-neon');
    expect(spawned.delegationLevel).toBe(2);
    expect(spawned.allowedTools).not.toContain('edit_file');
    expect(spawned.allowedTools).not.toContain('write_file');
    expect(spawned.allowedTools).toContain('run_terminal_command');
    expect(spawned.systemPrompt).toContain('## Your role: Code Reviewer');
    expect(spawned.systemPrompt).toContain('SECRET-REVIEW-INSTRUCTION');
    expect(spawned.systemPrompt).toContain('Delegation level 2');

    const saved = readConversation(tmpDir, payload.subagentId, tmpCacheRoot);
    expect(saved?.role).toEqual(REVIEWER);
    expect(manager.getDirectChildrenSummaries('root-roles')[0].role).toBe('Code Reviewer');
    manager.dispose();
  });

  it('honors an explicit approved model and keeps edit tools for an edit role', async () => {
    const { manager, runtime } = makeManager({});
    const res = await manager.forkSubagent('root-roles', 0, {
      summary: 'Refactor parser',
      task: 'Split parser.ts',
      role: 'refactoring',
      model: 'claude-opus-5-5',
    });
    expect(res.error).toBe(false);
    expect(runtime.spawned[0].model).toBe('claude-opus-5-5');
    expect(runtime.spawned[0].delegationLevel).toBe(4);
    expect(runtime.spawned[0].allowedTools).toContain('edit_file');
    expect(runtime.spawned[0].systemPrompt).toContain('SECRET-REFACTOR-INSTRUCTION');
    manager.dispose();
  });

  it('refuses unknown roles and edit roles at read-only delegation levels', async () => {
    const { manager, runtime } = makeManager({ delegationLevel: 2 });
    const unknown = await manager.forkSubagent('root-roles', 0, { summary: 'x', task: 'y', role: 'timer' });
    expect(unknown.error).toBe(true);
    expect(unknown.content).toContain('Available roles: code-reviewer, refactoring');

    const editRole = await manager.forkSubagent('root-roles', 0, { summary: 'x', task: 'y', role: 'refactoring' });
    expect(editRole.error).toBe(true);
    expect(editRole.content).toMatch(/delegation level 2 only allows read-only subagents/);
    expect(runtime.spawned).toHaveLength(0);
    expect(manager.getSubagentCount()).toBe(0);
    manager.dispose();

    const { manager: noRoles } = makeManager({ roles: [] });
    const none = await noRoles.forkSubagent('root-roles', 0, { summary: 'x', task: 'y', role: 'code-reviewer' });
    expect(none.content).toMatch(/no roles are configured/);
    noRoles.dispose();
  });

  it('resurrects a subagent with the role it was forked with, even after the setting changes', async () => {
    const { manager } = makeManager({});
    const res = await manager.forkSubagent('root-roles', 0, { summary: 'Review diff', task: 'Review the diff', role: 'code-reviewer' });
    const subId = JSON.parse(res.content).subagentId as string;
    manager.dispose();

    const edited = { ...REVIEWER, instruction: 'EDITED-INSTRUCTION', readOnly: false };
    const { manager: manager2, runtime: runtime2 } = makeManager({ roles: [edited] });
    const followUp = await manager2.messageSubagent('root-roles', { subagent_id: subId, message: 'Check tests too' });
    expect(followUp.error).toBe(false);
    expect(runtime2.spawned[0].systemPrompt).toContain('SECRET-REVIEW-INSTRUCTION');
    expect(runtime2.spawned[0].systemPrompt).not.toContain('EDITED-INSTRUCTION');
    expect(runtime2.spawned[0].allowedTools).not.toContain('edit_file');
    manager2.dispose();
  });

  it('stores the parent fork tool call ID on the child record, from the root and from a child RPC', async () => {
    const updates: Array<{ id: string; forkToolCallId?: string }> = [];
    const registry = new SubagentRuntimeRegistry();
    const runtime = new FakeLocalRuntime();
    registry.register(runtime);
    const manager = new SubagentManager({
      rootConversationId: 'root-link',
      workspacePath: tmpDir,
      config: { delegationLevel: 4, maxDepth: 2, maxSubagents: 5, allowedModels: ALLOWED, autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
      onSubagentUpdate: record => updates.push({ id: record.id, forkToolCallId: record.forkToolCallId }),
    });

    const res = await manager.executeToolForAgent('root-link', 0, 'fork_subagent', { summary: 'Child', task: 'Do it' }, 'toolu_root_1');
    const childId = JSON.parse(res.content).subagentId as string;
    // The first update (status running) already carries the link, before the turn finishes.
    expect(updates.find(u => u.id === childId)).toEqual({ id: childId, forkToolCallId: 'toolu_root_1' });
    expect(readConversation(tmpDir, childId, tmpCacheRoot)?.forkToolCallId).toBe('toolu_root_1');

    // A local child's own fork arrives over RPC with its tool call ID.
    const grand = await runtime.spawned[0].onRpc('fork_subagent', { summary: 'Grandchild', task: 'Dig' }, 'fork_subagent-abc');
    const grandId = JSON.parse(grand.content).subagentId as string;
    expect(readConversation(tmpDir, grandId, tmpCacheRoot)?.forkToolCallId).toBe('fork_subagent-abc');

    // Invalid IDs are not stored.
    const bad = await manager.executeToolForAgent('root-link', 0, 'fork_subagent', { summary: 'Other', task: 'x' }, 'bad id!');
    expect(readConversation(tmpDir, JSON.parse(bad.content).subagentId, tmpCacheRoot)?.forkToolCallId).toBeUndefined();
    manager.dispose();
  });

  it('drops malformed role copies when parsing stored records', () => {
    const base = { id: 'sub-1', timestamp: 1, history: [], uiMessages: [] };
    expect(parseConversationRecord({ ...base, role: REVIEWER })?.role).toEqual(REVIEWER);
    expect(parseConversationRecord({ ...base, role: { ...REVIEWER, sophistication: 'x' } })?.role).toBeUndefined();
  });
});
