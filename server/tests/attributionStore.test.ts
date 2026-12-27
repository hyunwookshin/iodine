import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AttributionStore,
  beginCommandCapture,
  clearAllObservers,
  clearAttributionStores,
  endCommandCapture,
  getAttributionStore,
  onCliToolCall,
  onCliToolResult,
  waitForPendingCliAttribution,
} from '../src/services/attribution';
import { TOOL_SCHEMAS } from '../src/services/fileTools';
import { SubagentManager } from '../src/services/subagents/subagentManager';
import { SubagentRuntimeRegistry } from '../src/services/subagents/runtimeRegistry';
import {
  CLAUDE_CODE_MODEL_ID,
  RUNTIME_CAPABILITIES,
  type SubagentHandle,
  type SubagentRuntime,
  type SubagentRuntimeEvent,
  type SubagentSpawnParams,
  type SubagentTurnResult,
} from '../src/services/subagents/types';
import { workingDiff } from '../src/services/workingDiff';
import { withFileLock } from '../src/services/fileLocks';

let repoDir: string;
let cacheRoot: string;

function git(args: string[]) {
  execFileSync('git', args, {
    cwd: repoDir,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

beforeEach(() => {
  clearAttributionStores();
  clearAllObservers();
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-attr-repo-'));
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-attr-cache-'));
  git(['init', '-b', 'main']);
});

afterEach(() => {
  clearAttributionStores();
  clearAllObservers();
  fs.rmSync(repoDir, { recursive: true, force: true });
  fs.rmSync(cacheRoot, { recursive: true, force: true });
});

describe('AttributionStore — persistence, lifecycle & concurrency', () => {
  it('handles atomic writes, external hash mismatch, HEAD-move rebase, rename, and edit-log compaction', async () => {
    const fileA = path.join(repoDir, 'a.ts');
    const headA = 'line1\nline2\nline3\nline4\n';
    fs.writeFileSync(fileA, headA, 'utf-8');
    git(['add', 'a.ts']);
    git(['commit', '-m', 'init']);

    const store = getAttributionStore(repoDir, cacheRoot);

    // Agent edits line 2
    const v1 = 'line1\nline2-agent\nline3\nline4\n';
    fs.writeFileSync(fileA, v1, 'utf-8');
    await store.recordWrite({
      filePath: fileA,
      before: headA,
      after: v1,
      writer: {
        kind: 'tool',
        toolCallId: 'tc-1',
        toolName: 'edit_file',
        conversationId: 'sub-1',
        rootConversationId: 'root-1',
        agentLabel: 'Code Reviewer',
        roleId: 'code-reviewer',
        runtime: 'local',
      },
    });

    // External tool modifies line 4 without going through Iodine
    const v2 = 'line1\nline2-agent\nline3\nline4-ext\n';
    fs.writeFileSync(fileA, v2, 'utf-8');
    const recAfterExt = await store.attributionFor('a.ts', v2);
    expect(recAfterExt?.lines[1].writer).toBe('edit:tc-1');
    expect(recAfterExt?.lines[3].writer).toBe('external');

    // Commit v2 -> HEAD moves -> record is pruned completely because disk === HEAD
    git(['add', 'a.ts']);
    git(['commit', '-m', 'commit v2']);
    const moved = await store.reconcileHeadMove();
    expect(moved).toBe(true);
    expect(store.hasRecord('a.ts')).toBe(false);

    // Edit again, partially commit only one line -> committed line resets to base, uncommitted keeps attribution
    const v3 = 'line1\nline2-agent\nline3-commit\nline4-ext\n';
    const v4 = 'line1-keep\nline2-agent\nline3-commit\nline4-ext\n';
    fs.writeFileSync(fileA, v3, 'utf-8');
    await store.recordWrite({
      filePath: fileA,
      before: v2,
      after: v3,
      writer: { kind: 'tool', toolCallId: 'tc-commit', agentLabel: 'Parent agent', runtime: 'local' },
    });
    git(['add', 'a.ts']);
    git(['commit', '-m', 'commit line3']);
    // Now add an uncommitted edit on line1 before reconcileHeadMove
    fs.writeFileSync(fileA, v4, 'utf-8');
    await store.recordWrite({
      filePath: fileA,
      before: v3,
      after: v4,
      writer: { kind: 'tool', toolCallId: 'tc-uncommitted', agentLabel: 'Test Writer', roleId: 'test-writer', runtime: 'local' },
    });
    await store.reconcileHeadMove();
    const afterPartial = await store.attributionFor('a.ts', v4);
    expect(afterPartial?.lines[0].writer).toBe('edit:tc-uncommitted');
    expect(afterPartial?.lines[2].writer).toBe('base');

    // Rename moves the record to the new path
    await store.handleRename('a.ts', 'b.ts');
    expect(store.hasRecord('a.ts')).toBe(false);
    expect(store.hasRecord('b.ts')).toBe(true);

    // Compaction drops unreferenced events older than 7 days while preserving referenced ones
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const oldLogEntry = JSON.stringify({
      editId: 'ancient-unref',
      kind: 'tool',
      path: 'old.ts',
      agentLabel: 'Old',
      linesAdded: 1,
      linesRemoved: 0,
      at: eightDaysAgo,
    });
    fs.appendFileSync(store.editsLogPath, `${oldLogEntry}\n`, 'utf-8');
    const reloaded = new AttributionStore(repoDir, cacheRoot);
    expect(reloaded.getEvent('ancient-unref')).toBeUndefined();
    expect(reloaded.getEvent('tc-uncommitted')).toBeDefined();
  });

  it('serializes 20 parallel recordWrite calls from two writers with zero lost updates (R11)', async () => {
    const filePath = path.join(repoDir, 'concurrent.txt');
    const baseLines = Array.from({ length: 20 }, (_, i) => `slot-${i}`);
    const head = `${baseLines.join('\n')}\n`;
    fs.writeFileSync(filePath, head, 'utf-8');
    git(['add', 'concurrent.txt']);
    git(['commit', '-m', 'init concurrent']);

    const store = getAttributionStore(repoDir, cacheRoot);
    let current = head;

    const tasks = Array.from({ length: 20 }, (_, i) => (async () => {
      const writerId = i % 2 === 0 ? `edit:wA-${i}` : `edit:wB-${i}`;
      const label = i % 2 === 0 ? 'Writer A' : 'Writer B';
      // Each parallel call reads & mutates through the same file lock cleanly.
      const before = current;
      const lines = before.split('\n');
      lines[i] = `slot-${i}-by-${i % 2 === 0 ? 'A' : 'B'}`;
      const after = lines.join('\n');
      current = after;
      fs.writeFileSync(filePath, after, 'utf-8');
      await store.recordWrite({
        filePath,
        before,
        after,
        writerId: writerId as `edit:${string}`,
        writer: { kind: 'tool', toolCallId: `${i % 2 === 0 ? 'wA' : 'wB'}-${i}`, agentLabel: label, runtime: 'local' },
      });
    })());

    await Promise.all(tasks);
    const finalDisk = fs.readFileSync(filePath, 'utf-8');
    const rec = await store.attributionFor('concurrent.txt', finalDisk);
    expect(rec).not.toBeNull();
    expect(rec!.lines.length).toBe(20);
    // Final record describes exact final disk content (zero corruption).
    const diff = await workingDiff(repoDir, cacheRoot);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0].hunks[0].lines.filter(l => l.type === 'add').every(l => Boolean(l.writer))).toBe(true);
  });
});

describe('End-to-end attribution — Phase 1 (3 subagents on Makefile) & Phase 2 (CLI + terminal)', () => {
  it('attributes 3 subagents editing/rewriting one Makefile through SubagentManager RPC and workingDiff', async () => {
    const makefile = path.join(repoDir, 'Makefile');
    const headContent = [
      'CC = gcc',
      'CFLAGS = -O2',
      'TARGET = app',
      'SRCS = main.c',
      'all:',
      '\t$(CC) $(CFLAGS) -o $(TARGET) $(SRCS)',
      'clean:',
      '\trm -f $(TARGET)',
    ].join('\n') + '\n';
    fs.writeFileSync(makefile, headContent, 'utf-8');
    git(['add', 'Makefile']);
    git(['commit', '-m', 'add Makefile']);

    const spawned = new Map<string, SubagentSpawnParams>();
    const resolvers = new Map<string, (r: SubagentTurnResult) => void>();

    const mockLocalRuntime: SubagentRuntime = {
      kind: 'local',
      capabilities: RUNTIME_CAPABILITIES.local,
      async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
        spawned.set(params.id, params);
        return {
          id: params.id,
          kind: 'local',
          sendTurn: () => new Promise(resolve => { resolvers.set(params.id, resolve); }),
          abort: () => {},
          dispose: () => {},
          onEvent: () => () => {},
        };
      },
    };

    const registry = new SubagentRuntimeRegistry();
    registry.register(mockLocalRuntime);

    const manager = new SubagentManager({
      rootConversationId: 'root-mk',
      workspacePath: repoDir,
      cacheRoot,
      config: {
        maxDepth: 2,
        maxSubagents: 5,
        allowedModels: ['gemini-4-hydrogen'],
        autoApproveAll: true,
        roles: [
          { id: 'code-reviewer', title: 'Code Reviewer', instruction: 'Review and polish code', sophistication: 'medium' },
          { id: 'test-writer', title: 'Test Writer', instruction: 'Write and update tests', sophistication: 'medium' },
        ],
      },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: false,
      registry,
    });
    manager.beginRootTurn('Update Makefile');

    const s1 = JSON.parse((await manager.forkSubagent('root-mk', 0, {
      summary: 'Update flags',
      task: 'Add -Wall to CFLAGS',
      role: 'code-reviewer',
      wait: false,
    })).content);
    const s2 = JSON.parse((await manager.forkSubagent('root-mk', 0, {
      summary: 'Add test target',
      task: 'Update CFLAGS and add test target',
      role: 'test-writer',
      wait: false,
    })).content);
    const s3 = JSON.parse((await manager.forkSubagent('root-mk', 0, {
      summary: 'Rewrite Makefile cleanly',
      task: 'Rewrite Makefile changing TARGET only',
      wait: false,
    })).content);

    // 1. Code Reviewer edits CFLAGS and SRCS
    const r1 = await spawned.get(s1.subagentId)!.onRpc('edit_file', {
      path: 'Makefile',
      old_string: 'CFLAGS = -O2',
      new_string: 'CFLAGS = -O2 -Wall',
    }, 'tc-rev-1');
    expect(r1.error).toBe(false);
    const r1b = await spawned.get(s1.subagentId)!.onRpc('edit_file', {
      path: 'Makefile',
      old_string: 'SRCS = main.c',
      new_string: 'SRCS = main.c util.c',
    }, 'tc-rev-2');
    expect(r1b.error).toBe(false);

    // Finish subagent 1 so subagent 2 can proceed cleanly
    resolvers.get(s1.subagentId)!({ text: 'Done 1', history: [], uiMessages: [] });
    await manager.waitSubagent('root-mk', { subagent_ids: [s1.subagentId] });

    // 2. Test Writer clobbers CFLAGS and adds a test target
    const r2 = await spawned.get(s2.subagentId)!.onRpc('edit_file', {
      path: 'Makefile',
      old_string: 'CFLAGS = -O2 -Wall',
      new_string: 'CFLAGS = -O2 -Wall -g',
    }, 'tc-test-1');
    expect(r2.error).toBe(false);

    resolvers.get(s2.subagentId)!({ text: 'Done 2', history: [], uiMessages: [] });
    await manager.waitSubagent('root-mk', { subagent_ids: [s2.subagentId] });

    // 3. Third subagent rewrites the WHOLE Makefile via write_file, changing only TARGET (R5)
    const rewritten = fs.readFileSync(makefile, 'utf-8').replace('TARGET = app', 'TARGET = app_v2');
    const r3 = await spawned.get(s3.subagentId)!.onRpc('write_file', {
      path: 'Makefile',
      content: rewritten,
    }, 'tc-sub3-1');
    expect(r3.error).toBe(false);

    resolvers.get(s3.subagentId)!({ text: 'Done 3', history: [], uiMessages: [] });
    await manager.waitSubagent('root-mk', { subagent_ids: [s3.subagentId] });
    manager.dispose();

    const diff = await workingDiff(repoDir, cacheRoot);
    expect(diff.files).toHaveLength(1);
    const addedLines = diff.files[0].hunks.flatMap(h => h.lines).filter(l => l.type === 'add');

    const cflagsLine = addedLines.find(l => l.text === 'CFLAGS = -O2 -Wall -g');
    const targetLine = addedLines.find(l => l.text === 'TARGET = app_v2');
    const srcsLine = addedLines.find(l => l.text === 'SRCS = main.c util.c');

    expect(cflagsLine?.writer).toBe('edit:tc-test-1');
    expect(cflagsLine?.over).toEqual(['edit:tc-rev-1']);
    expect(targetLine?.writer).toBe('edit:tc-sub3-1');
    expect(srcsLine?.writer).toBe('edit:tc-rev-2');

    expect(diff.writers?.['edit:tc-test-1']).toMatchObject({
      label: 'Test Writer',
      roleId: 'test-writer',
      conversationId: s2.subagentId,
      rootConversationId: 'root-mk',
      toolCallId: 'tc-test-1',
    });
    expect(diff.writers?.['edit:tc-rev-1']).toMatchObject({
      label: 'Code Reviewer',
      roleId: 'code-reviewer',
      conversationId: s1.subagentId,
      toolCallId: 'tc-rev-1',
    });
  });

  it('attributes Phase 2 external CLI (Claude Code) tool_call/tool_result, overlapping ambiguity, and terminal sed -i', async () => {
    const cliFile = path.join(repoDir, 'cli_target.ts');
    const cmdFile = path.join(repoDir, 'cmd_target.txt');
    fs.writeFileSync(cliFile, 'const a = 1;\nconst b = 2;\n', 'utf-8');
    fs.writeFileSync(cmdFile, 'hello world\nsecond line\n', 'utf-8');
    git(['add', '.']);
    git(['commit', '-m', 'init phase 2']);

    // 1. Fake Claude Code runtime emitting tool_call -> disk write -> tool_result
    let emitCli!: (evt: SubagentRuntimeEvent) => void;
    let finishCli!: (r: SubagentTurnResult) => void;
    const mockClaudeRuntime: SubagentRuntime = {
      kind: CLAUDE_CODE_MODEL_ID,
      capabilities: RUNTIME_CAPABILITIES['claude-code'],
      async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
        return {
          id: params.id,
          kind: CLAUDE_CODE_MODEL_ID,
          sendTurn: () => new Promise(resolve => { finishCli = resolve; }),
          abort: () => {},
          dispose: () => {},
          onEvent: listener => { emitCli = listener; return () => {}; },
        };
      },
    };
    const registry = new SubagentRuntimeRegistry();
    registry.register(mockClaudeRuntime);

    const manager = new SubagentManager({
      rootConversationId: 'root-p2',
      workspacePath: repoDir,
      cacheRoot,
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
    manager.beginRootTurn('Phase 2 test');

    const cc = JSON.parse((await manager.forkSubagent('root-p2', 0, {
      summary: 'CC edit',
      task: 'Edit cli_target.ts',
      runtime: 'claude-code',
      wait: false,
    })).content);

    emitCli({ type: 'tool_call', data: { id: 'cc-edit-1', name: 'Edit', input: { file_path: cliFile } } });
    fs.writeFileSync(cliFile, 'const a = 100;\nconst b = 2;\n', 'utf-8');
    emitCli({ type: 'tool_result', data: { tool_use_id: 'cc-edit-1', preview: 'ok', error: false } });
    await waitForPendingCliAttribution();

    finishCli({ text: 'Done', history: [], uiMessages: [] });
    await manager.waitSubagent('root-p2', { subagent_ids: [cc.subagentId] });
    manager.dispose();

    // 2. Overlapping CLI write window marks ambiguous: true
    await onCliToolCall({
      workspacePath: repoDir,
      cacheRoot,
      toolId: 'overlap-1',
      filePath: cliFile,
      writer: { conversationId: 'sub-o1', rootConversationId: 'root-p2', agentLabel: 'CLI One', runtime: 'claude-code' },
    });
    await onCliToolCall({
      workspacePath: repoDir,
      cacheRoot,
      toolId: 'overlap-2',
      filePath: cliFile,
      writer: { conversationId: 'sub-o2', rootConversationId: 'root-p2', agentLabel: 'CLI Two', runtime: 'antigravity' },
    });
    fs.writeFileSync(cliFile, 'const a = 100;\nconst b = 200;\n', 'utf-8');
    await onCliToolResult({ toolId: 'overlap-1', error: false });
    await onCliToolResult({ toolId: 'overlap-2', error: false });

    // 3. Terminal command capture window (simulating sed -i)
    beginCommandCapture({
      workspacePath: repoDir,
      cacheRoot,
      toolCallId: 'cmd-sed-1',
      writer: {
        kind: 'command',
        conversationId: 'root-p2',
        rootConversationId: 'root-p2',
        agentLabel: 'Parent agent',
        runtime: 'local',
      },
    });
    fs.writeFileSync(cmdFile, 'hello iodine\nsecond line\n', 'utf-8');
    await endCommandCapture('cmd-sed-1', [cmdFile]);

    const diff = await workingDiff(repoDir, cacheRoot);
    const cliDiff = diff.files.find(f => f.path === 'cli_target.ts')!;
    const cmdDiff = diff.files.find(f => f.path === 'cmd_target.txt')!;

    const lineA = cliDiff.hunks[0].lines.find(l => l.type === 'add' && l.text === 'const a = 100;');
    const lineB = cliDiff.hunks[0].lines.find(l => l.type === 'add' && l.text === 'const b = 200;');
    expect(lineA?.writer).toBe('edit:cc-edit-1');
    expect(diff.writers?.['edit:cc-edit-1']).toMatchObject({
      runtime: 'claude-code',
      conversationId: cc.subagentId,
      toolCallId: 'cc-edit-1',
    });
    expect(lineB?.writer).toBe('edit:overlap-1');
    expect(lineB?.ambiguous).toBe(true);
    expect(diff.writers?.['edit:overlap-1']?.ambiguousWith).toBe('CLI Two');

    const cmdLine = cmdDiff.hunks[0].lines.find(l => l.type === 'add' && l.text === 'hello iodine');
    expect(cmdLine?.writer).toBe('edit:cmd-sed-1');
    expect(diff.writers?.['edit:cmd-sed-1']).toMatchObject({
      kind: 'command',
      label: 'Parent agent',
      toolCallId: 'cmd-sed-1',
    });
  });

  it('credits each deleted line positionally to the matching replacement writer in multi-writer blocks', async () => {
    const file = path.join(repoDir, 'adjacent.ts');
    const base = 'const one = 1;\nconst two = 2;\nconst three = 3;\n';
    fs.writeFileSync(file, base, 'utf-8');
    git(['add', 'adjacent.ts']);
    git(['commit', '-m', 'add adjacent']);

    const store = getAttributionStore(repoDir, cacheRoot);
    const afterA = 'const one = 10;\nconst two = 2;\nconst three = 3;\n';
    fs.writeFileSync(file, afterA, 'utf-8');
    await store.recordWrite({
      filePath: file,
      before: base,
      after: afterA,
      writer: { kind: 'tool', toolCallId: 'tc-a', conversationId: 'sub-a', agentLabel: 'Agent A', runtime: 'local' },
    });

    const afterB = 'const one = 10;\nconst two = 20;\nconst three = 3;\n';
    fs.writeFileSync(file, afterB, 'utf-8');
    await store.recordWrite({
      filePath: file,
      before: afterA,
      after: afterB,
      writer: { kind: 'tool', toolCallId: 'tc-b', conversationId: 'sub-b', agentLabel: 'Agent B', runtime: 'local' },
    });

    const diff = await workingDiff(repoDir, cacheRoot);
    const lines = diff.files.find(f => f.path === 'adjacent.ts')!.hunks[0].lines;
    const delOne = lines.find(l => l.type === 'del' && l.text === 'const one = 1;');
    const delTwo = lines.find(l => l.type === 'del' && l.text === 'const two = 2;');
    expect(delOne?.writer).toBe('edit:tc-a');
    expect(delTwo?.writer).toBe('edit:tc-b');
  });

  it('serializes and supports re-entrancy across symlinked and real file paths in withFileLock', async () => {
    const realFile = path.join(repoDir, 'locked.txt');
    fs.writeFileSync(realFile, 'v0\n', 'utf-8');
    const linkDir = path.join(os.tmpdir(), `iodine-lock-sym-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    fs.symlinkSync(repoDir, linkDir);
    const symlinkFile = path.join(linkDir, 'locked.txt');

    try {
      const order: string[] = [];
      const first = withFileLock(symlinkFile, async () => {
        order.push('first:start');
        // Nested call using the resolved path must be re-entrant (no deadlock).
        await withFileLock(realFile, async () => {
          order.push('first:reentrant');
        });
        await new Promise(r => setTimeout(r, 30));
        order.push('first:end');
      });
      const second = withFileLock(realFile, async () => {
        order.push('second:start');
        order.push('second:end');
      });
      await Promise.all([first, second]);
      expect(order).toEqual(['first:start', 'first:reentrant', 'first:end', 'second:start', 'second:end']);
    } finally {
      fs.rmSync(linkDir, { force: true });
    }
  });
});

