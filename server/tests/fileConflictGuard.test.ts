import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TOOL_SCHEMAS } from '../src/services/fileTools';
import { FileConflictGuard, shouldGuardParentFileCall } from '../src/services/subagents/fileConflictGuard';
import { planPath, planningTool } from '../src/services/planning';
import { SubagentManager } from '../src/services/subagents/subagentManager';
import { SubagentRuntimeRegistry } from '../src/services/subagents/runtimeRegistry';
import { RPC_TOOLS } from '../src/services/subagents/subagentWorker';
import {
  CLAUDE_CODE_MODEL_ID,
  RUNTIME_CAPABILITIES,
  type SubagentHandle,
  type SubagentRuntime,
  type SubagentRuntimeEvent,
  type SubagentSpawnParams,
  type SubagentTurnResult,
} from '../src/services/subagents/types';

let tmpDir: string;
let tmpCacheRoot: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-conflict-guard-'));
  tmpCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-conflict-cache-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tmpCacheRoot, { recursive: true, force: true });
});

describe('FileConflictGuard', () => {
  it('blocks concurrent read/write by another agent until acknowledged, then clears when modifier finishes its turn', async () => {
    const guard = new FileConflictGuard();
    const targetFile = path.join(tmpDir, 'src', 'auth.ts');
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, 'export const v = 1;\n', 'utf-8');

    guard.beginAgentTurn({
      agentId: 'sub-a',
      agentName: 'Refactor auth (11111111)',
      instruction: 'Add token refresh retry logic',
      isSubagent: true,
    });
    guard.beginAgentTurn({
      agentId: 'sub-b',
      agentName: 'Add auth tests (22222222)',
      instruction: 'Write unit tests for auth.ts',
      isSubagent: true,
    });

    // Agent A writes auth.ts -> creates ephemeral marker
    const writeA = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-a',
      toolName: 'edit_file',
      input: { path: 'src/auth.ts' },
      execute: async () => ({ content: 'Edited src/auth.ts', preview: 'Edited', error: false }),
    });
    expect(writeA.error).toBe(false);

    // Agent A can freely read and edit its own modified file without acknowledging itself
    const readOwn = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-a',
      toolName: 'read_file',
      input: { path: targetFile },
      execute: async () => ({ content: 'export const v = 2;', preview: 'ok', error: false }),
    });
    expect(readOwn.error).toBe(false);

    // Agent B tries to read the same file (via absolute path) while A is mid-turn -> blocked
    const blockedRead = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-b',
      toolName: 'read_file',
      input: { path: targetFile },
      execute: async () => ({ content: 'should not run', preview: '', error: false }),
    });
    expect(blockedRead.error).toBe(true);
    expect(blockedRead.content).toContain('Refactor auth (11111111)');
    expect(blockedRead.content).toContain('Add token refresh retry logic');
    expect(blockedRead.content).toContain('acknowledge_modified_by');

    // Agent B retries read_file with exact agent name -> allowed (and marker stays owned by A)
    const ackedRead = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-b',
      toolName: 'read_file',
      input: { path: 'src/auth.ts', acknowledge_modified_by: 'Refactor auth (11111111)' },
      execute: async () => ({ content: 'export const v = 2;', preview: 'ok', error: false }),
    });
    expect(ackedRead.error).toBe(false);
    expect(guard.getMarker(targetFile)?.agentId).toBe('sub-a');

    // Once Agent A finishes its turn, the ephemeral marker is cleared -> B can edit without ack
    guard.endAgentTurn('sub-a');
    expect(guard.getMarker(targetFile)).toBeUndefined();

    const writeBAfterEnd = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-b',
      toolName: 'write_file',
      input: { path: 'src/auth.ts' },
      execute: async () => ({ content: 'File written', preview: 'ok', error: false }),
    });
    expect(writeBAfterEnd.error).toBe(false);
    expect(guard.getMarker(targetFile)?.agentId).toBe('sub-b');
  });

  it('re-blocks with latest modifier name if a third agent modifies the file between failed call and acknowledged retry', async () => {
    const guard = new FileConflictGuard();
    const targetFile = path.join(tmpDir, 'shared.ts');

    guard.beginAgentTurn({
      agentId: 'sub-a',
      agentName: 'Agent A (aaaaaaaa)',
      instruction: 'Edit shared constants',
      isSubagent: true,
    });
    guard.beginAgentTurn({
      agentId: 'sub-b',
      agentName: 'Agent B (bbbbbbbb)',
      instruction: 'Add helper export',
      isSubagent: true,
    });
    guard.beginAgentTurn({
      agentId: 'sub-c',
      agentName: 'Agent C (cccccccc)',
      instruction: 'Fix TypeScript types in shared.ts',
      isSubagent: true,
    });

    // 1. Agent A modifies shared.ts
    await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-a',
      toolName: 'edit_file',
      input: { path: 'shared.ts' },
      execute: async () => ({ content: 'ok', preview: 'ok', error: false }),
    });

    // 2. Agent B attempts edit without ack -> blocked, told last modifier is Agent A
    const bFirstAttempt = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-b',
      toolName: 'edit_file',
      input: { path: 'shared.ts' },
      execute: async () => ({ content: 'ok', preview: 'ok', error: false }),
    });
    expect(bFirstAttempt.error).toBe(true);
    expect(bFirstAttempt.content).toContain('Agent A (aaaaaaaa)');

    // 3. Before B retries, Agent C acknowledges Agent A and modifies shared.ts -> marker becomes Agent C
    const cEdit = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-c',
      toolName: 'edit_file',
      input: { path: 'shared.ts', acknowledge_modified_by: 'Agent A (aaaaaaaa)' },
      execute: async () => ({ content: 'ok', preview: 'ok', error: false }),
    });
    expect(cEdit.error).toBe(false);
    expect(guard.getMarker(targetFile)?.agentId).toBe('sub-c');

    // 4. Agent A finishes its turn -> must NOT clear Agent C's marker
    guard.endAgentTurn('sub-a');
    expect(guard.getMarker(targetFile)?.agentId).toBe('sub-c');

    // 5. Agent B retries with stale ack (Agent A) -> BLOCKED AGAIN, forcing ack of Agent C
    const bStaleAck = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-b',
      toolName: 'edit_file',
      input: { path: 'shared.ts', acknowledge_modified_by: 'Agent A (aaaaaaaa)' },
      execute: async () => ({ content: 'should not execute', preview: '', error: false }),
    });
    expect(bStaleAck.error).toBe(true);
    expect(bStaleAck.content).toContain('outdated');
    expect(bStaleAck.content).toContain('Agent C (cccccccc)');
    expect(bStaleAck.content).toContain('Fix TypeScript types in shared.ts');

    // 6. Agent B retries acknowledging Agent C -> succeeds and marker becomes Agent B
    const bFinalAck = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-b',
      toolName: 'edit_file',
      input: { path: 'shared.ts', acknowledge_modified_by: 'Agent C (cccccccc)' },
      execute: async () => ({ content: 'ok', preview: 'ok', error: false }),
    });
    expect(bFinalAck.error).toBe(false);
    expect(guard.getMarker(targetFile)?.agentId).toBe('sub-b');
  });

  it("blocks with the parent's marker only agents that were already running when the parent edited", async () => {
    const guard = new FileConflictGuard();
    const ok = async () => ({ content: 'ok', preview: 'ok', error: false });
    guard.beginAgentTurn({ agentId: 'root', agentName: 'Parent agent', instruction: 'Coordinate', isSubagent: false });
    guard.beginAgentTurn({ agentId: 'sub-early', agentName: 'Early (11111111)', instruction: 'Audit', isSubagent: true });

    await guard.runGuardedFileTool({ workspacePath: tmpDir, callerId: 'root', toolName: 'edit_file', input: { path: 'a.ts' }, execute: ok });

    // Forked after the edit: the parent started it, so it already sees the edited file.
    guard.beginAgentTurn({ agentId: 'sub-late', agentName: 'Reviewer (22222222)', instruction: 'Review a.ts', isSubagent: true });
    const lateRead = await guard.runGuardedFileTool({ workspacePath: tmpDir, callerId: 'sub-late', toolName: 'read_file', input: { path: 'a.ts' }, execute: ok });
    expect(lateRead.error).toBe(false);

    // Already running when the parent edited: may hold a stale view, so it must acknowledge.
    const earlyRead = await guard.runGuardedFileTool({ workspacePath: tmpDir, callerId: 'sub-early', toolName: 'read_file', input: { path: 'a.ts' }, execute: ok });
    expect(earlyRead.error).toBe(true);
    expect(earlyRead.content).toContain('Parent agent');

    // A follow-up turn after the edit counts as started by the parent too.
    guard.endAgentTurn('sub-early');
    guard.beginAgentTurn({ agentId: 'sub-early', agentName: 'Early (11111111)', instruction: 'Audit again', isSubagent: true });
    const followUpRead = await guard.runGuardedFileTool({ workspacePath: tmpDir, callerId: 'sub-early', toolName: 'read_file', input: { path: 'a.ts' }, execute: ok });
    expect(followUpRead.error).toBe(false);

    // Subagent markers still block agents forked later.
    await guard.runGuardedFileTool({ workspacePath: tmpDir, callerId: 'sub-late', toolName: 'edit_file', input: { path: 'a.ts' }, execute: ok });
    guard.beginAgentTurn({ agentId: 'sub-newest', agentName: 'Newest (33333333)', instruction: 'Tidy', isSubagent: true });
    const newestRead = await guard.runGuardedFileTool({ workspacePath: tmpDir, callerId: 'sub-newest', toolName: 'read_file', input: { path: 'a.ts' }, execute: ok });
    expect(newestRead.error).toBe(true);
    expect(newestRead.content).toContain('Reviewer (22222222)');
  });

  it('does not create a marker when a write or edit fails', async () => {
    const guard = new FileConflictGuard();
    const targetFile = path.join(tmpDir, 'fail.ts');

    guard.beginAgentTurn({
      agentId: 'sub-a',
      agentName: 'Agent A (11111111)',
      instruction: 'Edit fail.ts',
      isSubagent: true,
    });

    const failedEdit = await guard.runGuardedFileTool({
      workspacePath: tmpDir,
      callerId: 'sub-a',
      toolName: 'edit_file',
      input: { path: 'fail.ts' },
      execute: async () => ({ content: 'old_string not found', preview: 'old_string not found', error: true }),
    });
    expect(failedEdit.error).toBe(true);
    expect(guard.getMarker(targetFile)).toBeUndefined();
  });
});

describe('shouldGuardParentFileCall', () => {
  it('leaves the plan file to planningTool, which refuses it outside planning mode', () => {
    const plan = planPath(tmpDir);
    expect(shouldGuardParentFileCall(tmpDir, 'write_file', { path: plan, content: 'x' })).toBe(false);
    expect(shouldGuardParentFileCall(tmpDir, 'read_file', { path: path.relative(tmpDir, plan) })).toBe(false);
    expect(planningTool(tmpDir, 'write_file', { path: plan, content: 'x' })?.error).toBe(true);
    expect(fs.existsSync(plan)).toBe(false);
  });

  it('guards ordinary workspace file tools only', () => {
    expect(shouldGuardParentFileCall(tmpDir, 'edit_file', { path: 'src/a.ts' })).toBe(true);
    expect(shouldGuardParentFileCall(tmpDir, 'run_terminal_command', { command: 'ls' })).toBe(false);
    expect(shouldGuardParentFileCall(null, 'read_file', { path: 'src/a.ts' })).toBe(false);
  });
});

describe('SubagentManager concurrent file coordination', () => {
  it('routes worker file tools via RPC, enforces conflict markers between parallel subagents, and exposes schema params', async () => {
    // Schema & worker RPC sanity checks
    expect(RPC_TOOLS.has('read_file')).toBe(true);
    expect(RPC_TOOLS.has('write_file')).toBe(true);
    expect(RPC_TOOLS.has('edit_file')).toBe(true);
    expect(TOOL_SCHEMAS.read_file.parameters.properties.acknowledge_modified_by).toBeDefined();
    expect(TOOL_SCHEMAS.edit_file.parameters.properties.acknowledge_modified_by).toBeDefined();
    expect(TOOL_SCHEMAS.write_file.parameters.properties.acknowledge_modified_by).toBeDefined();

    const sharedPath = path.join(tmpDir, 'shared.ts');
    fs.writeFileSync(sharedPath, 'export const count = 0;\n', 'utf-8');

    const spawnedParams = new Map<string, SubagentSpawnParams>();
    const resolvers = new Map<string, (res: SubagentTurnResult) => void>();

    const controlledLocalRuntime: SubagentRuntime = {
      kind: 'local',
      capabilities: RUNTIME_CAPABILITIES.local,
      async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
        spawnedParams.set(params.id, params);
        return {
          id: params.id,
          kind: 'local',
          sendTurn: () => new Promise<SubagentTurnResult>(resolve => {
            resolvers.set(params.id, resolve);
          }),
          abort: () => {},
          dispose: () => {},
          onEvent: () => () => {},
        };
      },
    };

    const registry = new SubagentRuntimeRegistry();
    registry.register(controlledLocalRuntime);

    const manager = new SubagentManager({
      rootConversationId: 'root-race-1',
      workspacePath: tmpDir,
      cacheRoot: tmpCacheRoot,
      config: {
        maxDepth: 2,
        maxSubagents: 5,
        allowedModels: ['gemini-4-hydrogen'],
        autoApproveAll: true,
      },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: false,
      registry,
    });

    // Parent edits a file BEFORE any subagent is running -> should NOT falsely block later subagents
    manager.beginRootTurn('Coordinate parallel edits');
    const preForkEdit = await manager.executeFileToolForAgent('root-race-1', 'edit_file', {
      path: 'shared.ts',
      old_string: 'count = 0',
      new_string: 'count = 1',
    });
    expect(preForkEdit.error).toBe(false);

    // Fork 3 parallel subagents
    const forkA = JSON.parse((await manager.forkSubagent('root-race-1', 0, {
      summary: 'Worker Alpha',
      task: 'Increment count in shared.ts',
      wait: false,
    })).content);
    const forkB = JSON.parse((await manager.forkSubagent('root-race-1', 0, {
      summary: 'Worker Beta',
      task: 'Read and update shared.ts',
      wait: false,
    })).content);
    const forkC = JSON.parse((await manager.forkSubagent('root-race-1', 0, {
      summary: 'Worker Gamma',
      task: 'Annotate shared.ts',
      wait: false,
    })).content);

    const alphaRpc = spawnedParams.get(forkA.subagentId)!.onRpc;
    const betaRpc = spawnedParams.get(forkB.subagentId)!.onRpc;
    const gammaRpc = spawnedParams.get(forkC.subagentId)!.onRpc;

    // Alpha edits shared.ts via RPC -> succeeds (no pre-fork parent block!)
    const alphaEdit = await alphaRpc('edit_file', {
      path: 'shared.ts',
      old_string: 'count = 1',
      new_string: 'count = 2',
    });
    expect(alphaEdit.error).toBe(false);

    // Beta tries to read shared.ts while Alpha is mid-turn -> blocked with Alpha's name & task
    const betaReadBlocked = await betaRpc('read_file', { path: 'shared.ts' });
    expect(betaReadBlocked.error).toBe(true);
    expect(betaReadBlocked.content).toContain('Worker Alpha');
    expect(betaReadBlocked.content).toContain('Increment count in shared.ts');

    const alphaNameMatch = betaReadBlocked.content.match(/Last modifying agent: "([^"]+)"/);
    expect(alphaNameMatch).not.toBeNull();
    const alphaName = alphaNameMatch![1];

    // Gamma intervenes, acknowledging Alpha, and edits shared.ts
    const gammaEdit = await gammaRpc('edit_file', {
      path: 'shared.ts',
      old_string: 'count = 2',
      new_string: 'count = 3',
      acknowledge_modified_by: alphaName,
    });
    expect(gammaEdit.error).toBe(false);

    // Beta retries with Alpha's name -> blocked AGAIN because Gamma modified shared.ts in between
    const betaStaleRetry = await betaRpc('edit_file', {
      path: 'shared.ts',
      old_string: 'count = 3',
      new_string: 'count = 4',
      acknowledge_modified_by: alphaName,
    });
    expect(betaStaleRetry.error).toBe(true);
    expect(betaStaleRetry.content).toContain('Worker Gamma');

    const gammaName = betaStaleRetry.content.match(/Last modifying agent: "([^"]+)"/)![1];

    // Beta retries with Gamma's name -> succeeds and writes count = 4 to disk
    const betaSuccess = await betaRpc('edit_file', {
      path: 'shared.ts',
      old_string: 'count = 3',
      new_string: 'count = 4',
      acknowledge_modified_by: gammaName,
    });
    expect(betaSuccess.error).toBe(false);
    expect(fs.readFileSync(sharedPath, 'utf-8')).toContain('count = 4');

    // All three are mid-turn, so set_timer would be refused for the parent.
    expect(manager.runningSubagentNames()).toHaveLength(3);
    expect(manager.runningSubagentNames().some(name => name.startsWith('Worker Beta ('))).toBe(true);

    // Finish Beta's turn -> Beta's marker clears so Parent can read without ack
    resolvers.get(forkB.subagentId)!({ text: 'Done B', history: [], uiMessages: [] });
    await manager.waitSubagent('root-race-1', { subagent_ids: [forkB.subagentId] });

    const parentReadAfterBetaDone = await manager.executeFileToolForAgent('root-race-1', 'read_file', {
      path: 'shared.ts',
    });
    expect(parentReadAfterBetaDone.error).toBe(false);
    expect(parentReadAfterBetaDone.content).toContain('count = 4');

    // Finish remaining workers & dispose cleanly
    resolvers.get(forkA.subagentId)!({ text: 'Done A', history: [], uiMessages: [] });
    resolvers.get(forkC.subagentId)!({ text: 'Done C', history: [], uiMessages: [] });
    await manager.waitSubagent('root-race-1', {});
    expect(manager.runningSubagentNames()).toEqual([]);
    manager.dispose();
  });

  it('writes a marker file for Claude Code subagents and points their prompt at it', async () => {
    fs.writeFileSync(path.join(tmpDir, 'shared.ts'), 'export const n = 0;\n', 'utf-8');
    let systemPrompt = '';
    let finishTurn!: (res: SubagentTurnResult) => void;
    const registry = new SubagentRuntimeRegistry();
    registry.register({
      kind: CLAUDE_CODE_MODEL_ID,
      capabilities: RUNTIME_CAPABILITIES['claude-code'],
      async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
        systemPrompt = params.systemPrompt;
        return {
          id: params.id,
          kind: CLAUDE_CODE_MODEL_ID,
          sendTurn: () => new Promise<SubagentTurnResult>(resolve => { finishTurn = resolve; }),
          abort: () => {},
          dispose: () => {},
          onEvent: () => () => {},
        };
      },
    });
    const manager = new SubagentManager({
      rootConversationId: 'root-cli-markers',
      workspacePath: tmpDir,
      cacheRoot: tmpCacheRoot,
      config: { maxDepth: 2, maxSubagents: 5, allowedModels: [CLAUDE_CODE_MODEL_ID], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: false,
      registry,
    });
    manager.beginRootTurn('Coordinate');

    const forked = JSON.parse((await manager.forkSubagent('root-cli-markers', 0, {
      summary: 'CC worker',
      task: 'Edit shared.ts',
      runtime: 'claude-code',
      wait: false,
    })).content);

    const markerFile = systemPrompt.match(/read `([^`]+\.json)`/)?.[1];
    expect(markerFile).toBeDefined();
    expect(markerFile!.startsWith(tmpCacheRoot)).toBe(true);
    expect(systemPrompt).toContain('"CC worker (');
    const readMarkers = () => JSON.parse(fs.readFileSync(markerFile!, 'utf-8')).markers;
    expect(readMarkers()).toEqual([]);

    // The parent edits while the CC subagent is running -> listed for it.
    await manager.executeFileToolForAgent('root-cli-markers', 'edit_file', {
      path: 'shared.ts', old_string: 'n = 0', new_string: 'n = 1',
    });
    expect(readMarkers()).toMatchObject([{ path: 'shared.ts', agentName: 'Parent agent', instruction: 'Coordinate' }]);

    // Its turn ends -> nothing to watch for until the next turn.
    finishTurn({ text: 'Done', history: [], uiMessages: [] });
    await manager.waitSubagent('root-cli-markers', { subagent_ids: [forked.subagentId] });
    expect(readMarkers()).toEqual([]);

    manager.dispose();
    expect(fs.existsSync(markerFile!)).toBe(false);
  });

  it('records ephemeral markers when an external CLI subagent emits a write/edit tool_call event', async () => {
    const filePath = path.join(tmpDir, 'cli.ts');
    fs.writeFileSync(filePath, 'export const x = 1;\n', 'utf-8');

    let emitCliEvent: ((evt: SubagentRuntimeEvent) => void) | null = null;
    let finishCliTurn!: (res: SubagentTurnResult) => void;

    const mockClaudeRuntime: SubagentRuntime = {
      kind: CLAUDE_CODE_MODEL_ID,
      capabilities: RUNTIME_CAPABILITIES['claude-code'],
      async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
        return {
          id: params.id,
          kind: CLAUDE_CODE_MODEL_ID,
          sendTurn: () => new Promise<SubagentTurnResult>(resolve => {
            finishCliTurn = resolve;
          }),
          abort: () => {},
          dispose: () => {},
          onEvent: listener => {
            emitCliEvent = listener;
            return () => { emitCliEvent = null; };
          },
        };
      },
    };

    const registry = new SubagentRuntimeRegistry();
    registry.register(mockClaudeRuntime);

    const manager = new SubagentManager({
      rootConversationId: 'root-cli-race',
      workspacePath: tmpDir,
      cacheRoot: tmpCacheRoot,
      config: {
        maxDepth: 2,
        maxSubagents: 5,
        allowedModels: [CLAUDE_CODE_MODEL_ID, 'gemini-4-hydrogen'],
        autoApproveAll: true,
      },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: false,
      registry,
    });
    manager.beginRootTurn('Run Claude Code edit');

    const forked = JSON.parse((await manager.forkSubagent('root-cli-race', 0, {
      summary: 'CC refactor',
      task: 'Refactor cli.ts',
      runtime: 'claude-code',
      wait: false,
    })).content);

    // Claude Code emits an Edit tool_call while still mid-turn
    emitCliEvent!({
      type: 'tool_call',
      data: { id: 'tool-1', name: 'Edit', input: { file_path: filePath } },
    });

    // Parent trying to read cli.ts while CC is mid-turn gets blocked until acknowledging CC
    const blocked = await manager.executeFileToolForAgent('root-cli-race', 'read_file', { path: 'cli.ts' });
    expect(blocked.error).toBe(true);
    expect(blocked.content).toContain('CC refactor');

    // Completing CC's turn clears the ephemeral marker automatically
    finishCliTurn({ text: 'Finished', history: [], uiMessages: [] });
    await manager.waitSubagent('root-cli-race', { subagent_ids: [forked.subagentId] });

    const unblocked = await manager.executeFileToolForAgent('root-cli-race', 'read_file', { path: 'cli.ts' });
    expect(unblocked.error).toBe(false);
    manager.dispose();
  });
});

