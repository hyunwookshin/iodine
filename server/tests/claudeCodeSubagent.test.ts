import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TOOL_SCHEMAS } from '../src/services/fileTools';
import { readConversation } from '../src/services/conversationStore';
import { setRootPathMemoryOnly } from '../src/state';
import { SubagentManager } from '../src/services/subagents/subagentManager';
import { SubagentRuntimeRegistry } from '../src/services/subagents/runtimeRegistry';
import { buildParentSubagentGuidance, buildSubagentSystemPrompt } from '../src/services/subagents/subagentPrompt';
import {
  ClaudeCodeSubagentRuntime,
  buildClaudeCodeArgs,
  computeClaudeCodeDisallowedTools,
  encodeClaudeProjectDir,
  parseClaudeSessionJsonl,
  probeClaudeCodeStatus,
  resolveClaudeExecutable,
  syncClaudeCodeSessionRecord,
} from '../src/services/subagents/claudeCode';
import {
  CLAUDE_CODE_MODEL_ID,
  RUNTIME_CAPABILITIES,
  computeAllowedSubagentTools,
  resolveClaudeCodeModel,
  resolveSubagentModel,
} from '../src/services/subagents/types';

let tmpDir: string;
let tmpCacheRoot: string;
let tmpClaudeProjects: string;
let fakeClaudeScript: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-cc-ws-'));
  tmpCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-cc-cache-'));
  tmpClaudeProjects = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-cc-projects-'));
  setRootPathMemoryOnly(tmpDir);

  // Create an executable fake `claude` CLI script that mimics headless stream-json output
  // and logs every invocation's argv + stdin so tests can verify exact flags and resume behavior.
  fakeClaudeScript = path.join(tmpDir, 'fake-claude.mjs');
  const scriptSource = `#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('2.1.292 (Claude Code)\\n');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.FAKE_CLAUDE_SIGNED_OUT === '1') {
    process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: 'none' }) + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'dev@example.com',
    subscriptionType: 'max',
    hasApiKey: 'ANTHROPIC_API_KEY' in process.env,
  }) + '\\n');
  process.exit(0);
}
const logFile = path.join(process.cwd(), '.fake-claude-invocations.jsonl');
let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

const resumeIdx = args.indexOf('--resume');
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : 'cc-sess-550e8400-e29b-41d4';

fs.appendFileSync(logFile, JSON.stringify({
  args,
  prompt,
  sessionId,
  hasClaudeCodeEnv: 'CLAUDECODE' in process.env,
  hasAnthropicApiKey: 'ANTHROPIC_API_KEY' in process.env,
}) + '\\n');

const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet' });
emit({
  type: 'assistant',
  session_id: sessionId,
  message: {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'Checking workspace files.' },
      { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'README.md' } },
    ],
  },
});
emit({
  type: 'user',
  session_id: sessionId,
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'README content ok' }],
  },
});
emit({
  type: 'assistant',
  session_id: sessionId,
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: (resumeIdx >= 0 ? 'Resumed reply: ' : 'Initial reply: ') + prompt.trim() }],
  },
});
emit({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: sessionId,
  result: (resumeIdx >= 0 ? 'Resumed reply: ' : 'Initial reply: ') + prompt.trim(),
});
`;
  fs.writeFileSync(fakeClaudeScript, scriptSource, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tmpCacheRoot, { recursive: true, force: true });
  fs.rmSync(tmpClaudeProjects, { recursive: true, force: true });
});

describe('Claude Code headless subagent runtime', () => {
  it('disallows nested subagent tools always and file editing + git write tools at delegation levels 1 and 2', () => {
    expect(computeClaudeCodeDisallowedTools(3)).toEqual(['Agent', 'Task']);
    expect(computeClaudeCodeDisallowedTools(5)).toEqual(['Agent', 'Task']);
    expect(computeClaudeCodeDisallowedTools(1)).toEqual([
      'Agent',
      'Task',
      'Edit',
      'Write',
      'NotebookEdit',
      'Bash(git commit *)',
      'Bash(git push *)',
      'Bash(git add *)',
    ]);
    expect(computeClaudeCodeDisallowedTools(2)).toEqual([
      'Agent',
      'Task',
      'Edit',
      'Write',
      'NotebookEdit',
      'Bash(git commit *)',
      'Bash(git push *)',
      'Bash(git add *)',
    ]);

    expect(RUNTIME_CAPABILITIES['claude-code'].canFork).toBe(false);
    const allowed = computeAllowedSubagentTools(Object.keys(TOOL_SCHEMAS), RUNTIME_CAPABILITIES['claude-code'], 1, 3, 5);
    expect(allowed).not.toContain('fork_subagent');
    expect(allowed).not.toContain('message_subagent');

    const firstArgs = buildClaudeCodeArgs({
      summary: 'Audit API routes',
      systemPrompt: 'Follow instructions',
      delegationLevel: 1,
    });
    expect(firstArgs).toContain('-p');
    expect(firstArgs).toContain('--dangerously-skip-permissions');
    expect(firstArgs).toContain('--disallowedTools');
    expect(firstArgs[firstArgs.indexOf('--disallowedTools') + 1]).toBe(
      'Agent,Task,Edit,Write,NotebookEdit,Bash(git commit *),Bash(git push *),Bash(git add *)',
    );
    expect(firstArgs).toContain('-n');
    expect(firstArgs).toContain('--append-system-prompt');
    expect(firstArgs).not.toContain('--resume');

    const resumeArgs = buildClaudeCodeArgs({
      sessionId: 'sess-1234',
      summary: 'Audit API routes',
      systemPrompt: 'Follow instructions',
      delegationLevel: 3,
    });
    expect(resumeArgs).toContain('--resume');
    expect(resumeArgs[resumeArgs.indexOf('--resume') + 1]).toBe('sess-1234');
    expect(resumeArgs).not.toContain('--append-system-prompt');
  });

  it('resolves claude-code model, surfaces guidance to parent, and prevents nested forking in prompt', () => {
    const spec = resolveSubagentModel('claude-code', ['gemini-4-hydrogen', 'claude-code']);
    expect(spec).toMatchObject({ provider: 'claude-code', model: CLAUDE_CODE_MODEL_ID, label: 'Claude Code' });

    const parentGuidance = buildParentSubagentGuidance({
      maxDepth: 2,
      maxSubagents: 5,
      allowedModels: ['claude-code'],
      autoApproveAll: true,
    }, 0);
    expect(parentGuidance).toContain('claude-code');
    expect(parentGuidance).toMatch(/cannot fork further child subagents/i);

    const childPrompt = buildSubagentSystemPrompt({
      id: 'sub-cc-1',
      summary: 'Refactor parser',
      depth: 1,
      maxDepth: 3,
      maxSubagents: 5,
      runtime: 'claude-code',
      workspacePath: tmpDir,
      forkContext: { task: 'Refactor parser' },
      allowedModels: ['claude-code'],
    });
    expect(childPrompt).toMatch(/headless Claude Code/i);
    expect(childPrompt).toMatch(/CANNOT update plan task progress yourself/);
    expect(childPrompt).not.toMatch(/You CAN update existing plan task progress/);
    expect(childPrompt).toMatch(/CANNOT fork further child subagents/i);
  });

  it('forks a Claude Code subagent, persists session ID, resumes across turns/restarts, and syncs external IDE turns', async () => {
    const prevClaudeCode = process.env.CLAUDECODE;
    const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
    process.env.CLAUDECODE = '1';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-be-stripped';
    try {
      const registry = new SubagentRuntimeRegistry();
      registry.register(new ClaudeCodeSubagentRuntime({ executable: fakeClaudeScript }));

      const config = {
        delegationLevel: 3 as const,
        maxDepth: 2,
        maxSubagents: 5,
        allowedModels: [CLAUDE_CODE_MODEL_ID],
        autoApproveAll: true,
      };

      const manager1 = new SubagentManager({
        rootConversationId: 'root-cc',
        workspacePath: tmpDir,
        config,
        allToolNames: Object.keys(TOOL_SCHEMAS),
        redactSecrets: true,
        registry,
        cacheRoot: tmpCacheRoot,
        claudeProjectsDir: tmpClaudeProjects,
      });

      // Forking without explicit runtime automatically picks claude-code when it's the resolved model
      const forked = await manager1.forkSubagent('root-cc', 0, {
        summary: 'Inspect README',
        task: 'Read the README and summarize',
      });
      expect(forked.error).toBe(false);
      const parsedFork = JSON.parse(forked.content);
      expect(parsedFork.runtime).toBe('claude-code');
      expect(parsedFork.model).toBe('claude-code');
      expect(parsedFork.claudeSessionId).toBe('cc-sess-550e8400-e29b-41d4');
      expect(parsedFork.response).toContain('Initial reply: Read the README and summarize');

      // Session ID and UI tool blocks were persisted alongside the conversation on disk
      const saved = readConversation(tmpDir, parsedFork.subagentId, tmpCacheRoot);
      expect(saved?.runtime).toBe('claude-code');
      expect(saved?.claudeSessionId).toBe('cc-sess-550e8400-e29b-41d4');
      expect(saved?.uiMessages).toHaveLength(2);
      const assistantUi = saved?.uiMessages[1] as { blocks: Array<{ type: string; name?: string; pending?: boolean }> };
      expect(assistantUi.blocks.some(b => b.type === 'thought')).toBe(true);
      expect(assistantUi.blocks.some(b => b.type === 'tool' && b.name === 'Read' && b.pending === false)).toBe(true);
      manager1.dispose();

      // Simulate the user resuming this session externally in Claude Code console/IDE
      // and adding another turn to ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl
      const projectDir = path.join(tmpClaudeProjects, encodeClaudeProjectDir(tmpDir));
      fs.mkdirSync(projectDir, { recursive: true });
      const jsonlPath = path.join(projectDir, 'cc-sess-550e8400-e29b-41d4.jsonl');
      const now = Date.now() + 5000;
      const externalLines = [
        JSON.stringify({ type: 'user', uuid: 'u1', timestamp: new Date(now - 3000).toISOString(), message: { role: 'user', content: 'Read the README and summarize' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: new Date(now - 2000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Initial reply: Read the README and summarize' }] } }),
        JSON.stringify({ type: 'user', uuid: 'u2', timestamp: new Date(now - 1000).toISOString(), message: { role: 'user', content: 'External turn from Claude Code IDE' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a2', timestamp: new Date(now).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Done in Claude Code IDE!' }] } }),
      ].join('\n');
      fs.writeFileSync(jsonlPath, externalLines, 'utf-8');

      // Sync picks up the external turns into Iodine's conversation record
      const synced = syncClaudeCodeSessionRecord(tmpDir, saved!, {
        cacheRoot: tmpCacheRoot,
        claudeProjectsDir: tmpClaudeProjects,
      });
      expect(synced.history).toHaveLength(4);
      expect(synced.history[2]).toEqual({ role: 'user', content: 'External turn from Claude Code IDE' });
      expect(synced.history[3]).toEqual({ role: 'assistant', content: 'Done in Claude Code IDE!' });

      // New manager (simulating a later parent turn) hydrates the synced turns and resumes via `--resume`
      const manager2 = new SubagentManager({
        rootConversationId: 'root-cc',
        workspacePath: tmpDir,
        config,
        allToolNames: Object.keys(TOOL_SCHEMAS),
        redactSecrets: true,
        registry,
        cacheRoot: tmpCacheRoot,
        claudeProjectsDir: tmpClaudeProjects,
      });

      const children = manager2.getDirectChildrenSummaries('root-cc');
      expect(children).toHaveLength(1);
      expect(children[0].claudeSessionId).toBe('cc-sess-550e8400-e29b-41d4');
      expect(children[0].turns).toBe(2);

      const followUp = await manager2.messageSubagent('root-cc', {
        subagent_id: parsedFork.subagentId,
        message: 'Now check package.json too',
      });
      expect(followUp.error).toBe(false);
      const parsedFollowUp = JSON.parse(followUp.content);
      expect(parsedFollowUp.resurrected).toBe(true);
      expect(parsedFollowUp.response).toContain('Resumed reply: Now check package.json too');
      manager2.dispose();

      // Verify exact CLI invocations logged by fake-claude
      const invocations = fs.readFileSync(path.join(tmpDir, '.fake-claude-invocations.jsonl'), 'utf-8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { args: string[]; prompt: string; hasClaudeCodeEnv: boolean; hasAnthropicApiKey: boolean });
      expect(invocations).toHaveLength(2);
      expect(invocations[0].hasClaudeCodeEnv).toBe(false);
      expect(invocations[0].hasAnthropicApiKey).toBe(false);
      expect(invocations[0].args).not.toContain('--resume');
      // No Claude model approved: Claude Code keeps its own default model
      expect(invocations.every(inv => !inv.args.includes('--model'))).toBe(true);
      expect(invocations[1].args).toContain('--resume');
      expect(invocations[1].args).toContain('cc-sess-550e8400-e29b-41d4');
    } finally {
      if (prevClaudeCode === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prevClaudeCode;
      if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
    }
  });

  it('picks the Claude Code model only from the approved Claude pool and passes it to --model on every turn', async () => {
    const allowed = ['gemini-4-hydrogen', 'claude-sonnet-5-6', 'claude-opus-5-5', CLAUDE_CODE_MODEL_ID];
    expect(resolveClaudeCodeModel('claude-opus-5-5', allowed)?.model).toBe('claude-opus-5-5');
    expect(resolveClaudeCodeModel('claude-fable-5-2', allowed)?.model).toBe('claude-sonnet-5-6');
    expect(resolveClaudeCodeModel('gemini-4-hydrogen', allowed)?.model).toBe('claude-sonnet-5-6');
    expect(resolveClaudeCodeModel(undefined, allowed)?.model).toBe('claude-sonnet-5-6');
    expect(resolveClaudeCodeModel('claude-opus-5-5', ['gemini-4-hydrogen', CLAUDE_CODE_MODEL_ID])).toBeNull();

    // Old records carry 'claude-code'; malformed IDs never reach argv
    expect(buildClaudeCodeArgs({ summary: 's', systemPrompt: '', model: CLAUDE_CODE_MODEL_ID })).not.toContain('--model');
    expect(buildClaudeCodeArgs({ summary: 's', systemPrompt: '', model: 'claude-x --help' })).not.toContain('--model');

    const parentGuidance = buildParentSubagentGuidance({ maxDepth: 2, maxSubagents: 5, allowedModels: allowed, autoApproveAll: true }, 0);
    expect(parentGuidance).toContain('pass `runtime: "claude-code"` with `model` set to one of `claude-sonnet-5-6`, `claude-opus-5-5`');

    const registry = new SubagentRuntimeRegistry();
    registry.register(new ClaudeCodeSubagentRuntime({ executable: fakeClaudeScript }));
    const manager = new SubagentManager({
      rootConversationId: 'root-cc-model',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 5, allowedModels: allowed, autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
      claudeProjectsDir: tmpClaudeProjects,
    });

    const forked = await manager.forkSubagent('root-cc-model', 0, {
      summary: 'Opus task',
      task: 'Review the parser',
      runtime: 'claude-code',
      model: 'claude-opus-5-5',
    });
    expect(forked.error).toBe(false);
    const parsedFork = JSON.parse(forked.content);
    expect(parsedFork.runtime).toBe('claude-code');
    expect(parsedFork.model).toBe('claude-opus-5-5');
    expect(readConversation(tmpDir, parsedFork.subagentId, tmpCacheRoot)?.provider).toBe('claude-code');

    const followUp = await manager.messageSubagent('root-cc-model', {
      subagent_id: parsedFork.subagentId,
      message: 'And the lexer',
    });
    expect(followUp.error).toBe(false);
    manager.dispose();

    const invocations = fs.readFileSync(path.join(tmpDir, '.fake-claude-invocations.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { args: string[] });
    expect(invocations).toHaveLength(2);
    for (const inv of invocations) {
      expect(inv.args[inv.args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
    }
    expect(invocations[1].args).toContain('--resume');
  });

  it('refuses runtime="claude-code" when Claude Code is not checked in allowedModels', async () => {
    const registry = new SubagentRuntimeRegistry();
    registry.register(new ClaudeCodeSubagentRuntime({ executable: fakeClaudeScript }));

    const manager = new SubagentManager({
      rootConversationId: 'root-cc-disabled',
      workspacePath: tmpDir,
      config: { maxDepth: 2, maxSubagents: 5, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
    });

    const res = await manager.forkSubagent('root-cc-disabled', 0, {
      summary: 'Try CC',
      task: 'Do work',
      runtime: 'claude-code',
    });
    expect(res.error).toBe(true);
    expect(res.content).toMatch(/Settings.*Allowed subagent models/i);
    expect(manager.getSubagentCount()).toBe(0);
    manager.dispose();
  });

  it('parses Claude Code JSONL transcripts with grouped tool_use + tool_result blocks and skips meta/sidechain lines', () => {
    const raw = [
      JSON.stringify({ type: 'user', uuid: 'm0', isMeta: true, message: { role: 'user', content: 'internal meta' } }),
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-22T18:00:00.000Z', message: { role: 'user', content: 'Run tests' } }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-12-22T18:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-9', name: 'Bash', input: { command: 'npm test' } }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'tr1',
        timestamp: '2026-12-22T18:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-9', content: 'All 12 passed', is_error: false }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-12-22T18:00:03.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Tests are green.' }] },
      }),
    ].join('\n');

    const parsed = parseClaudeSessionJsonl(raw);
    expect(parsed.history).toEqual([
      { role: 'user', content: 'Run tests' },
      { role: 'assistant', content: 'Tests are green.' },
    ]);
    expect(parsed.uiMessages).toHaveLength(2);
    const assistant = parsed.uiMessages[1];
    expect(assistant.role).toBe('assistant');
    if (assistant.role === 'assistant') {
      expect(assistant.blocks).toHaveLength(2);
      expect(assistant.blocks[0]).toMatchObject({ type: 'tool', id: 'tool-9', name: 'Bash', result: 'All 12 passed', error: false, pending: false });
      expect(assistant.blocks[1]).toEqual({ type: 'text', content: 'Tests are green.' });
    }
  });

  it('survives EPIPE cleanly when claude exits immediately before reading a large prompt', async () => {
    const fastFailScript = path.join(tmpDir, 'fast-fail-claude.mjs');
    fs.writeFileSync(fastFailScript, '#!/usr/bin/env node\nprocess.stderr.write("auth failed\\n");\nprocess.exit(1);\n', { mode: 0o755 });

    const runtime = new ClaudeCodeSubagentRuntime({ executable: fastFailScript });
    const handle = await runtime.spawn({
      id: 'sub-epipe',
      parentId: 'root-epipe',
      rootId: 'root-epipe',
      depth: 1,
      summary: 'Large prompt test',
      workspacePath: tmpDir,
      provider: 'claude-code',
      model: 'claude-code',
      systemPrompt: 'test',
      allowedTools: [],
      redactSecrets: true,
      onRpc: async () => ({ content: '', preview: '', error: false }),
    });

    // > 512 KB exceeds OS pipe buffer (~64 KB) and triggers async EPIPE on stdin
    const hugePrompt = 'X'.repeat(512 * 1024);
    const result = await handle.sendTurn(hugePrompt);
    expect(result.error).toMatch(/auth failed|exited with error/i);
    handle.dispose();
  });

  it('redacts secrets in synced Claude Code transcripts by default (text, thinking, tool input, tool result)', () => {
    const secretKey = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-AAAAAA';
    const ghToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const raw = [
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-22T18:00:00.000Z', message: { role: 'user', content: `Check key ${secretKey}` } }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-12-22T18:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: `Found token ${ghToken}` },
            { type: 'tool_use', id: 'tu-sec', name: 'Bash', input: { command: `echo ${ghToken}` } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'tr1',
        timestamp: '2026-12-22T18:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-sec', content: `ANTHROPIC_API_KEY=${secretKey}` }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-12-22T18:00:03.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: `Saw ${secretKey} and ${ghToken}` }] },
      }),
    ].join('\n');

    const redacted = parseClaudeSessionJsonl(raw);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain(secretKey);
    expect(serialized).not.toContain(ghToken);
    expect(serialized).toContain('[REDACTED:');

    const unredacted = parseClaudeSessionJsonl(raw, { redactSecrets: false });
    expect(JSON.stringify(unredacted)).toContain(secretKey);
  });

  it('recovers a stale running status left by a crash and syncs external turns, while skipping live-running turns', () => {
    const projectDir = path.join(tmpClaudeProjects, encodeClaudeProjectDir(tmpDir));
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionId = 'cc-sess-crash-recovery';
    const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      jsonlPath,
      [
        JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-22T18:00:00.000Z', message: { role: 'user', content: 'Start work' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-12-22T18:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Finished in console' }] } }),
      ].join('\n'),
      'utf-8',
    );

    const staleRunningRecord = {
      id: 'sub-stale',
      parentId: 'root-stale',
      rootId: 'root-stale',
      depth: 1,
      runtime: 'claude-code' as const,
      provider: 'claude-code',
      model: 'claude-code',
      status: 'running' as const,
      claudeSessionId: sessionId,
      timestamp: 1000,
      history: [{ role: 'user' as const, content: 'Start work' }],
      uiMessages: [],
    };

    // When genuinely live-running in this process, sync must skip
    const skipped = syncClaudeCodeSessionRecord(tmpDir, staleRunningRecord, {
      cacheRoot: tmpCacheRoot,
      claudeProjectsDir: tmpClaudeProjects,
      isLiveRunning: true,
    });
    expect(skipped.status).toBe('running');
    expect(skipped.history).toHaveLength(1);

    // When NOT live-running (stale after crash), sync recovers status and imports external turns
    const recovered = syncClaudeCodeSessionRecord(tmpDir, staleRunningRecord, {
      cacheRoot: tmpCacheRoot,
      claudeProjectsDir: tmpClaudeProjects,
      isLiveRunning: false,
    });
    expect(recovered.status).toBe('completed');
    expect(recovered.history).toHaveLength(2);
    expect(recovered.history[1].content).toBe('Finished in console');
  });

  it('probes missing, signed-out, signed-in, and ~/.local/bin/claude off-PATH binaries cleanly', async () => {
    const missing = await probeClaudeCodeStatus(path.join(tmpDir, 'does-not-exist-claude'));
    expect(missing.installed).toBe(false);
    expect(missing.authenticated).toBe(false);

    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-leak';
    try {
      const signedIn = await probeClaudeCodeStatus(fakeClaudeScript);
      expect(signedIn.installed).toBe(true);
      expect(signedIn.onPath).toBe(false);
      expect(signedIn.version).toContain('2.1.292');
      expect(signedIn.authenticated).toBe(true);
      expect(signedIn.authMethod).toBe('claude.ai');
      expect(signedIn.authDetail).toContain('dev@example.com');
      expect(signedIn.authDetail).toContain('max');
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }

    process.env.FAKE_CLAUDE_SIGNED_OUT = '1';
    try {
      const signedOut = await probeClaudeCodeStatus(fakeClaudeScript);
      expect(signedOut.installed).toBe(true);
      expect(signedOut.authenticated).toBe(false);
    } finally {
      delete process.env.FAKE_CLAUDE_SIGNED_OUT;
    }

    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-cc-home-'));
    const prevHome = process.env.HOME;
    const prevPath = process.env.PATH;
    try {
      const localBin = path.join(fakeHome, '.local', 'bin');
      fs.mkdirSync(localBin, { recursive: true });
      const installedClaude = path.join(localBin, 'claude');
      fs.writeFileSync(installedClaude, '#!/bin/sh\necho claude 2.0\n', { mode: 0o755 });
      process.env.HOME = fakeHome;
      process.env.PATH = '/usr/bin:/bin';
      expect(resolveClaudeExecutable()).toBe(installedClaude);
    } finally {
      process.env.HOME = prevHome;
      process.env.PATH = prevPath;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

