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
  AntigravitySubagentRuntime,
  buildAntigravityArgs,
  buildAntigravitySessionSettings,
  extractCleanAgyUserMessage,
  findAgyTranscriptJsonl,
  matchAgyModelId,
  parseAgyTranscriptJsonl,
  probeAgyStatus,
  resolveAgyExecutable,
  syncAntigravitySessionRecord,
} from '../src/services/subagents/antigravity';
import {
  ANTIGRAVITY_MODEL_ID,
  RUNTIME_CAPABILITIES,
  computeAllowedSubagentTools,
  resolveAntigravityGeminiModel,
  resolveSubagentModel,
} from '../src/services/subagents/types';

let tmpDir: string;
let tmpCacheRoot: string;
let tmpBrainDir: string;
let fakeAgyScript: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-agy-ws-'));
  tmpCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-agy-cache-'));
  tmpBrainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-agy-brain-'));
  setRootPathMemoryOnly(tmpDir);

  fakeAgyScript = path.join(tmpDir, 'fake-agy.mjs');
  const scriptSource = `#!/usr/bin/env node
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('agy 0.9.1\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  // Mirrors real agy 1.6.2 output: effort suffixes, and Helium without the "4".
  process.stderr.write('Fetching available models...\\n');
  for (const id of ['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-helium-high', 'gemini-helium-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low', 'claude-opus-5-5-high']) {
    process.stdout.write(id + '\\tLabel\\n');
  }
  process.exit(0);
}
if (args[0] === 'login' && args[1] === '--status') {
  if (process.env.FAKE_AGY_SIGNED_OUT === '1') {
    process.stderr.write('Not signed in\\n');
    process.exit(1);
  }
  process.stdout.write('Signed in as pro-user@example.com\\n');
  process.exit(0);
}

const logFile = path.join(process.cwd(), '.fake-agy-invocations.jsonl');
let stdinData = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) stdinData += chunk;

const pIdx = args.indexOf('-p');
const argPrompt = pIdx >= 0 ? args[pIdx + 1] : '';
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : 'agy-conv-055a398f-db14';

fs.appendFileSync(logFile, JSON.stringify({
  args,
  argPrompt,
  stdinLen: stdinData.length,
  convId,
  hasGeminiKey: 'GEMINI_API_KEY' in process.env,
  hasGoogleKey: 'GOOGLE_API_KEY' in process.env,
}) + '\\n');

const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ event: 'init', conversation_id: convId, model: 'gemini-4-neon', workspace: process.cwd() });
emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 1,
    source: 'MODEL',
    type: 'THINKING',
    thought_delta: 'Analyzing repository structure.',
  },
});
emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 2,
    step_type: 'tool',
    tool_name: 'read_file',
    tool_info: { parameters: { Path: 'package.json' } },
    state: 'ACTIVE',
  },
});
emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 2,
    step_type: 'tool',
    tool_name: 'read_file',
    tool_info: { parameters: { Path: 'package.json' }, output: '{"name":"iodine"}' },
    state: 'DONE',
  },
});
const reply = (convIdx >= 0 ? 'Resumed agy: ' : 'Initial agy: ') + (stdinData || argPrompt).slice(-40).trim();
emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 3,
    step_type: 'text',
    text_delta: reply,
  },
});
emit({
  event: 'result',
  result: {
    conversation_id: convId,
    status: 'SUCCESS',
    response: reply,
  },
});
`;
  fs.writeFileSync(fakeAgyScript, scriptSource, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tmpCacheRoot, { recursive: true, force: true });
  fs.rmSync(tmpBrainDir, { recursive: true, force: true });
});

describe('Antigravity CLI (agy) headless subagent runtime', () => {
  it('probes missing, signed-out, signed-in, and ~/.gemini/bin/agy off-PATH binaries cleanly', async () => {
    const missing = await probeAgyStatus(path.join(tmpDir, 'does-not-exist-agy'));
    expect(missing.installed).toBe(false);
    expect(missing.authenticated).toBe(false);

    const signedIn = await probeAgyStatus(fakeAgyScript);
    expect(signedIn.installed).toBe(true);
    expect(signedIn.onPath).toBe(false);
    expect(signedIn.version).toContain('agy 0.9.1');
    expect(signedIn.authenticated).toBe(true);
    expect(signedIn.authDetail).toContain('pro-user@example.com');

    // Verify ~/.gemini/bin/agy discovery when PATH does not include ~/.gemini/bin
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-agy-home-'));
    const prevHome = process.env.HOME;
    const prevPath = process.env.PATH;
    try {
      const geminiBin = path.join(fakeHome, '.gemini', 'bin');
      fs.mkdirSync(geminiBin, { recursive: true });
      const installedAgy = path.join(geminiBin, 'agy');
      fs.writeFileSync(installedAgy, '#!/bin/sh\necho agy 1.0\n', { mode: 0o755 });
      process.env.HOME = fakeHome;
      process.env.PATH = '/usr/bin:/bin';
      expect(resolveAgyExecutable()).toBe(installedAgy);
    } finally {
      process.env.HOME = prevHome;
      process.env.PATH = prevPath;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }

    process.env.FAKE_AGY_SIGNED_OUT = '1';
    try {
      const signedOut = await probeAgyStatus(fakeAgyScript);
      expect(signedOut.installed).toBe(true);
      expect(signedOut.authenticated).toBe(false);
    } finally {
      delete process.env.FAKE_AGY_SIGNED_OUT;
    }
  });

  it('disallows nested forks and enforces delegation levels via --settings and --sandbox', () => {
    expect(RUNTIME_CAPABILITIES.antigravity.canFork).toBe(false);
    const allowed = computeAllowedSubagentTools(Object.keys(TOOL_SCHEMAS), RUNTIME_CAPABILITIES.antigravity, 1, 3, 5);
    expect(allowed).not.toContain('fork_subagent');

    const lvl3 = buildAntigravitySessionSettings(3);
    expect(lvl3).toBeNull();

    const lvl2 = buildAntigravitySessionSettings(2)!;
    expect(lvl2.permissions.deny).toEqual([
      'write_file(*)',
      'command(git commit)',
      'command(git push)',
      'command(git add)',
    ]);

    const lvl1 = buildAntigravitySessionSettings(1)!;
    expect(lvl1.permissions.deny).toContain('write_file(*)');
    expect(lvl1.permissions.deny).toContain('command(rm)');
    expect(lvl1.permissions.deny).toContain('command(mv)');

    const spec = resolveSubagentModel('antigravity', ['gemini-4-hydrogen', 'antigravity']);
    expect(spec).toMatchObject({ provider: 'antigravity', model: ANTIGRAVITY_MODEL_ID, label: 'Antigravity CLI' });

    const parentGuidance = buildParentSubagentGuidance({
      maxDepth: 2,
      maxSubagents: 5,
      allowedModels: ['antigravity'],
      autoApproveAll: true,
    }, 0);
    expect(parentGuidance).toContain('antigravity');
    expect(parentGuidance).toMatch(/cannot fork further child subagents/i);

    const childPrompt = buildSubagentSystemPrompt({
      id: 'sub-agy-1',
      summary: 'Review routes',
      depth: 1,
      maxDepth: 3,
      maxSubagents: 5,
      runtime: 'antigravity',
      workspacePath: tmpDir,
      forkContext: { task: 'Review routes' },
      allowedModels: ['antigravity'],
    });
    expect(childPrompt).toMatch(/headless Antigravity CLI/i);
    expect(childPrompt).toMatch(/CANNOT update plan task progress yourself/);
    expect(childPrompt).not.toMatch(/You CAN update existing plan task progress/);
    expect(childPrompt).toMatch(/CANNOT fork further child subagents/i);

    const small = buildAntigravityArgs({ prompt: 'short prompt', delegationLevel: 1 });
    expect(small.stdinPayload).toBeNull();
    expect(small.args).toContain('--sandbox');
    expect(small.args).toContain('--settings');
    expect(small.args).toContain('--disable-slash-commands');
    expect(small.args).toContain('-p');
    expect(small.args).toContain('short prompt');

    const large = buildAntigravityArgs({ conversationId: 'conv-123', prompt: 'Z'.repeat(32 * 1024), delegationLevel: 3 });
    expect(large.stdinPayload).toHaveLength(32 * 1024);
    expect(large.args).not.toContain('--sandbox');
    expect(large.args).not.toContain('--settings');
    expect(large.args).toContain('--conversation');
    expect(large.args).toContain('conv-123');
  });

  it('forks an Antigravity subagent, strips GEMINI_API_KEY, persists conversation ID, syncs external agy terminal turns, and resumes via --conversation', async () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGoogle = process.env.GOOGLE_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSyFakeKeyShouldBeStripped';
    process.env.GOOGLE_API_KEY = 'AIzaSyFakeGoogleKey';
    try {
      const registry = new SubagentRuntimeRegistry();
      registry.register(new AntigravitySubagentRuntime({ executable: fakeAgyScript }));

      const config = {
        delegationLevel: 3 as const,
        maxDepth: 2,
        maxSubagents: 5,
        allowedModels: [ANTIGRAVITY_MODEL_ID],
        autoApproveAll: true,
      };

      const manager1 = new SubagentManager({
        rootConversationId: 'root-agy',
        workspacePath: tmpDir,
        config,
        allToolNames: Object.keys(TOOL_SCHEMAS),
        redactSecrets: true,
        registry,
        cacheRoot: tmpCacheRoot,
        antigravityBrainDirs: [tmpBrainDir],
      });

      const forked = await manager1.forkSubagent('root-agy', 0, {
        summary: 'Audit package.json',
        task: 'Inspect dependencies',
      });
      expect(forked.error).toBe(false);
      const parsedFork = JSON.parse(forked.content);
      expect(parsedFork.runtime).toBe('antigravity');
      // No Gemini model approved, so the Settings fallback is used.
      expect(parsedFork.model).toBe('gemini-4-hydrogen');
      expect(parsedFork.antigravityConversationId).toBe('agy-conv-055a398f-db14');
      expect(parsedFork.response).toContain('Initial agy:');

      const saved = readConversation(tmpDir, parsedFork.subagentId, tmpCacheRoot);
      expect(saved?.runtime).toBe('antigravity');
      expect(saved?.antigravityConversationId).toBe('agy-conv-055a398f-db14');
      expect(saved?.uiMessages).toHaveLength(2);
      const assistantUi = saved?.uiMessages[1] as { blocks: Array<{ type: string; id?: string; name?: string; result?: string; pending?: boolean }> };
      expect(assistantUi.blocks.some(b => b.type === 'thought')).toBe(true);
      const toolBlocks = assistantUi.blocks.filter(b => b.type === 'tool');
      expect(toolBlocks).toHaveLength(1);
      expect(toolBlocks[0]).toMatchObject({ id: 'step-2', name: 'read_file', result: '{"name":"iodine"}', pending: false });
      manager1.dispose();

      // Simulate user interacting with the session in `agy` terminal and writing to transcript.jsonl
      const convDir = path.join(tmpBrainDir, 'agy-conv-055a398f-db14', '.system_generated', 'logs');
      fs.mkdirSync(convDir, { recursive: true });
      const now = Date.now() + 5000;
      fs.writeFileSync(
        path.join(convDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', created_at: new Date(now - 3000).toISOString(), content: 'Inspect dependencies' }),
          JSON.stringify({ step_index: 2, source: 'MODEL', created_at: new Date(now - 2000).toISOString(), content: 'Initial agy: Inspect dependencies' }),
          JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', created_at: new Date(now - 1000).toISOString(), content: 'Follow up in agy terminal' }),
          JSON.stringify({ step_index: 4, source: 'MODEL', created_at: new Date(now).toISOString(), content: 'Updated from agy terminal!' }),
        ].join('\n'),
        'utf-8',
      );

      // Hydrating a new manager picks up the external agy terminal turns and resumes with --conversation
      const manager2 = new SubagentManager({
        rootConversationId: 'root-agy',
        workspacePath: tmpDir,
        config,
        allToolNames: Object.keys(TOOL_SCHEMAS),
        redactSecrets: true,
        registry,
        cacheRoot: tmpCacheRoot,
        antigravityBrainDirs: [tmpBrainDir],
      });

      const children = manager2.getDirectChildrenSummaries('root-agy');
      expect(children).toHaveLength(1);
      expect(children[0].antigravityConversationId).toBe('agy-conv-055a398f-db14');
      expect(children[0].turns).toBe(2);

      const followUp = await manager2.messageSubagent('root-agy', {
        subagent_id: parsedFork.subagentId,
        message: 'Check scripts next',
      });
      expect(followUp.error).toBe(false);
      expect(JSON.parse(followUp.content).response).toContain('Resumed agy:');
      manager2.dispose();

      const invocations = fs.readFileSync(path.join(tmpDir, '.fake-agy-invocations.jsonl'), 'utf-8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { args: string[]; hasGeminiKey: boolean; hasGoogleKey: boolean });
      expect(invocations).toHaveLength(2);
      expect(invocations[0].hasGeminiKey).toBe(false);
      expect(invocations[0].hasGoogleKey).toBe(false);
      expect(invocations[0].args).not.toContain('--conversation');
      expect(invocations[1].args).toContain('--conversation');
      expect(invocations[1].args).toContain('agy-conv-055a398f-db14');
      // The mapped agy model is passed on the first turn and again on resume.
      for (const inv of invocations) {
        expect(inv.args[inv.args.indexOf('--model') + 1]).toBe('gemini-4-hydrogen-high');
      }
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogle;
    }
  });

  it('runs Antigravity subagents only on approved Gemini models, mapped to agy model IDs', async () => {
    const registry = new SubagentRuntimeRegistry();
    registry.register(new AntigravitySubagentRuntime({ executable: fakeAgyScript }));
    const manager = new SubagentManager({
      rootConversationId: 'root-agy-models',
      workspacePath: tmpDir,
      config: {
        delegationLevel: 3 as const,
        maxDepth: 2,
        maxSubagents: 5,
        allowedModels: [ANTIGRAVITY_MODEL_ID, 'gemini-4-neon', 'gemini-4-helium', 'claude-opus-5-5'],
        autoApproveAll: true,
      },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: true,
      registry,
      cacheRoot: tmpCacheRoot,
      antigravityBrainDirs: [tmpBrainDir],
    });

    const fork = async (model: string) => {
      const res = await manager.forkSubagent('root-agy-models', 0, { summary: `Use ${model}`, task: 'Say hi', runtime: 'antigravity', model });
      expect(res.error).toBe(false);
      return JSON.parse(res.content).model as string;
    };

    // Approved Gemini model is honoured; Helium maps to agy's version-less ID.
    expect(await fork('gemini-4-helium')).toBe('gemini-4-helium');
    // Unapproved Gemini model and approved non-Gemini model both fall back to the first approved Gemini model.
    expect(await fork('gemini-4-hydrogen')).toBe('gemini-4-neon');
    expect(await fork('claude-opus-5-5')).toBe('gemini-4-neon');

    const modelArgs = fs.readFileSync(path.join(tmpDir, '.fake-agy-invocations.jsonl'), 'utf-8')
      .trim().split('\n')
      .map(line => (JSON.parse(line) as { args: string[] }).args)
      .map(args => args[args.indexOf('--model') + 1]);
    expect(modelArgs).toEqual(['gemini-helium-high', 'gemini-4-neon-high', 'gemini-4-neon-high']);

    expect(matchAgyModelId('gemini-4-neon', ['gemini-4-neon-low', 'gemini-4-neon-high'])).toBe('gemini-4-neon-high');
    expect(matchAgyModelId('gemini-4-neon', ['gemini-4-neon-low'])).toBe('gemini-4-neon-low');
    expect(matchAgyModelId('gemini-9-quasar', ['gemini-4-neon-high'])).toBeNull();
    expect(resolveAntigravityGeminiModel(undefined, [ANTIGRAVITY_MODEL_ID]).model).toBe('gemini-4-hydrogen');
  });

  it('survives EPIPE cleanly when agy exits immediately before reading a large piped prompt', async () => {
    const fastFail = path.join(tmpDir, 'fast-fail-agy.mjs');
    fs.writeFileSync(fastFail, '#!/usr/bin/env node\nprocess.stderr.write("not signed in\\n");\nprocess.exit(1);\n', { mode: 0o755 });

    const runtime = new AntigravitySubagentRuntime({ executable: fastFail });
    const handle = await runtime.spawn({
      id: 'sub-agy-epipe',
      parentId: 'root-epipe',
      rootId: 'root-epipe',
      depth: 1,
      summary: 'Large prompt test',
      workspacePath: tmpDir,
      provider: 'antigravity',
      model: 'antigravity',
      systemPrompt: 'test',
      allowedTools: [],
      redactSecrets: true,
      onRpc: async () => ({ content: '', preview: '', error: false }),
    });

    const result = await handle.sendTurn('A'.repeat(256 * 1024));
    expect(result.error).toMatch(/not signed in|exited with error/i);
    handle.dispose();
  });

  it('redacts secrets in synced Antigravity transcripts and recovers stale running records after crashes', () => {
    const ghToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const raw = [
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', content: `Use token ${ghToken}` }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        thought: `Saw ${ghToken}`,
        tool_calls: [{ id: 't1', name: 'run_command', args: { command: `echo ${ghToken}` }, result: `TOKEN=${ghToken}` }],
        content: `Done with ${ghToken}`,
      }),
    ].join('\n');

    const parsed = parseAgyTranscriptJsonl(raw);
    expect(JSON.stringify(parsed)).not.toContain(ghToken);
    expect(JSON.stringify(parsed)).toContain('[REDACTED:');

    const convDir = path.join(tmpBrainDir, 'agy-stale-conv');
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, 'transcript.jsonl'), raw, 'utf-8');

    const stale = {
      id: 'sub-agy-stale',
      parentId: 'root-s',
      rootId: 'root-s',
      depth: 1,
      runtime: 'antigravity' as const,
      provider: 'antigravity',
      model: 'antigravity',
      status: 'running' as const,
      antigravityConversationId: 'agy-stale-conv',
      timestamp: 1000,
      history: [{ role: 'user' as const, content: 'start' }],
      uiMessages: [],
    };

    const skipped = syncAntigravitySessionRecord(tmpDir, stale, {
      cacheRoot: tmpCacheRoot,
      brainDirs: [tmpBrainDir],
      isLiveRunning: true,
    });
    expect(skipped.status).toBe('running');

    const recovered = syncAntigravitySessionRecord(tmpDir, stale, {
      cacheRoot: tmpCacheRoot,
      brainDirs: [tmpBrainDir],
      isLiveRunning: false,
    });
    expect(recovered.status).toBe('completed');
    expect(recovered.history).toHaveLength(2);
    expect(JSON.stringify(recovered)).not.toContain(ghToken);
  });

  it('syncs from transcript_full.jsonl so mid-entry truncation never leaks the hidden preamble, and repairs records synced from the truncated file', () => {
    const userStep = (content: string) => JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content });
    const replyStep = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Docs written.' });
    // Real agy truncation cuts the middle of long entries, dropping the closing tag.
    const truncated = `<USER_REQUEST>\n<subagent_instructions>\nYou are a child subagent…\n<truncated 2384 bytes>\nWrite the docs.\n</USER_REQUEST>`;
    const full = `<USER_REQUEST>\n<subagent_instructions>\nYou are a child subagent…\n</subagent_instructions>\n\nWrite the docs.\n</USER_REQUEST>`;

    const logsDir = path.join(tmpBrainDir, 'agy-trunc-conv', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [userStep(truncated), replyStep].join('\n'), 'utf-8');
    fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), [userStep(full), replyStep].join('\n'), 'utf-8');

    expect(findAgyTranscriptJsonl('agy-trunc-conv', [tmpBrainDir])).toBe(path.join(logsDir, 'transcript_full.jsonl'));

    // A record previously synced from the truncated file, already marked as up to date.
    const leaked = {
      id: 'sub-agy-trunc',
      parentId: 'root-t',
      rootId: 'root-t',
      depth: 1,
      runtime: 'antigravity' as const,
      provider: 'antigravity',
      model: 'antigravity',
      status: 'completed' as const,
      antigravityConversationId: 'agy-trunc-conv',
      antigravitySyncedAt: Date.now() + 60_000,
      timestamp: 1000,
      history: [
        { role: 'user' as const, content: '<subagent_instructions>\nYou are a child subagent…\n<truncated 2384 bytes>\nWrite the docs.' },
        { role: 'assistant' as const, content: 'Docs written.' },
      ],
      uiMessages: [],
    };

    const repaired = syncAntigravitySessionRecord(tmpDir, leaked, { cacheRoot: tmpCacheRoot, brainDirs: [tmpBrainDir] });
    expect(repaired.history[0]).toEqual({ role: 'user', content: 'Write the docs.' });
    expect(JSON.stringify(repaired.uiMessages)).not.toContain('subagent_instructions');
  });

  it('parses real Antigravity transcript.jsonl: attaches GENERIC tool output to PLANNER_RESPONSE tool_calls and strips hidden prompt wrappers', () => {
    const wrappedFirstUser = `<USER_REQUEST>
<subagent_instructions>
You are a child subagent. Never edit plans.
</subagent_instructions>

Read README.md and say hello
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-22T18:00:00-08:00.
</ADDITIONAL_METADATA>`;

    expect(extractCleanAgyUserMessage(wrappedFirstUser)).toBe('Read README.md and say hello');

    const realTranscript = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-23T02:00:00Z',
        content: wrappedFirstUser,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-23T02:00:01Z',
        thinking: 'I will read README.md first.',
        tool_calls: [{ name: 'read_file', args: { Path: '"/Users/hshin/repo/README.md"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-23T02:00:02Z',
        content: 'Created At: 2026-12-22T18:00:02-08:00\nCompleted At: 2026-12-22T18:00:02-08:00\nShowing lines 1-2 of 2\n# Iodine',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-23T02:00:03Z',
        content: 'hello',
      }),
    ].join('\n');

    const parsed = parseAgyTranscriptJsonl(realTranscript);
    expect(parsed.history).toEqual([
      { role: 'user', content: 'Read README.md and say hello' },
      { role: 'assistant', content: 'hello' },
    ]);
    expect(parsed.uiMessages).toHaveLength(2);
    expect(parsed.uiMessages[0]).toMatchObject({ role: 'user', content: 'Read README.md and say hello' });
    const assistant = parsed.uiMessages[1];
    expect(assistant.role).toBe('assistant');
    if (assistant.role === 'assistant') {
      const toolBlocks = assistant.blocks.filter(b => b.type === 'tool');
      const textBlocks = assistant.blocks.filter(b => b.type === 'text');
      expect(toolBlocks).toHaveLength(1);
      expect(toolBlocks[0]).toMatchObject({
        type: 'tool',
        name: 'read_file',
        input: { Path: '/Users/hshin/repo/README.md' },
        result: 'Showing lines 1-2 of 2\n# Iodine',
        error: false,
        pending: false,
      });
      expect(textBlocks).toEqual([{ type: 'text', content: 'hello' }]);
    }
  });

  it('kills the agy process and returns a clear error immediately when a step_type="subagent" event is emitted', async () => {
    const forkAttemptScript = path.join(tmpDir, 'fork-attempt-agy.mjs');
    fs.writeFileSync(
      forkAttemptScript,
      `#!/usr/bin/env node
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ event: 'init', conversation_id: 'agy-conv-nested-attempt' });
emit({
  event: 'step_update',
  step_update: {
    conversation_id: 'agy-conv-nested-attempt',
    step_index: 1,
    step_type: 'subagent',
    state: 'ACTIVE',
  },
});
// Keep process alive unless killed by runtime
setTimeout(() => { process.exit(0); }, 30000);
`,
      { mode: 0o755 },
    );

    const runtime = new AntigravitySubagentRuntime({ executable: forkAttemptScript });
    const handle = await runtime.spawn({
      id: 'sub-agy-no-fork',
      parentId: 'root-no-fork',
      rootId: 'root-no-fork',
      depth: 1,
      summary: 'No nested fork test',
      workspacePath: tmpDir,
      provider: 'antigravity',
      model: 'antigravity',
      systemPrompt: 'test',
      allowedTools: [],
      redactSecrets: true,
      onRpc: async () => ({ content: '', preview: '', error: false }),
    });

    const start = Date.now();
    const res = await handle.sendTurn('Try spawning a subagent');
    const elapsedMs = Date.now() - start;

    expect(res.error).toMatch(/nested subagent.*not permitted/i);
    expect(res.antigravityConversationId).toBe('agy-conv-nested-attempt');
    expect(elapsedMs).toBeLessThan(5000);
    handle.dispose();
  });
});

