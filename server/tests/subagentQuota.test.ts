import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildQuotaRecommendation,
  checkAntigravityQuota,
  checkClaudeCodeQuota,
  classifyQuotaRisk,
  clearQuotaCaches,
  filterAntigravityGeminiWindows,
  parseAgyUsageOutput,
  parseClaudeRateLimitEvent,
  readCachedClaudeCodeQuota,
  recordClaudeCodeRateLimit,
  recordClaudeCodeRateLimitError,
} from '../src/services/subagents/quota';
import { buildParentSubagentGuidance } from '../src/services/subagents/subagentPrompt';
import { SubagentManager } from '../src/services/subagents/subagentManager';
import { ClaudeCodeSubagentRuntime } from '../src/services/subagents/claudeCode/runtime';
import { RPC_TOOLS } from '../src/services/subagents/subagentWorker';
import {
  ANTIGRAVITY_MODEL_ID,
  CLAUDE_CODE_MODEL_ID,
  SUBAGENT_ORCHESTRATION_TOOLS,
  computeAllowedSubagentTools,
  RUNTIME_CAPABILITIES,
} from '../src/services/subagents/types';
import { TOOL_SCHEMAS } from '../src/services/fileTools';

let tmpDir: string;

function makeExecutableScript(name: string, body: string): string {
  const filePath = path.join(tmpDir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return filePath;
}

beforeEach(() => {
  clearQuotaCaches();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-quota-test-'));
});

afterEach(() => {
  clearQuotaCaches();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('CLI quota parsing & risk classification', () => {
  it('parses nested agy usage --json command.data.groups.buckets payloads', () => {
    const sample = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: 'Gemini',
              buckets: [
                { id: 'gemini-5h', remaining_fraction: 0.18, reset_time: '2026-12-22T23:00:00Z' },
                { id: 'gemini-weekly', remaining_fraction: 0.72, reset_time: '2026-12-28T00:00:00Z' },
              ],
            },
          ],
        },
      },
    });
    const windows = parseAgyUsageOutput(sample);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      id: 'Gemini:gemini-5h',
      remainingPercent: 18,
      resetAt: '2026-12-22T23:00:00Z',
    });
    expect(windows[1].remainingPercent).toBe(72);

    const classified = classifyQuotaRisk(windows);
    expect(classified).toEqual({ risk: 'low', minRemainingPercent: 18 });
  });

  it('parses plain-text agy usage fallback output', () => {
    const text = [
      'Antigravity Usage',
      'Gemini 5h: 42% remaining (resets in 2h 10m)',
      'Weekly pool: 65% used (resets Mon)',
    ].join('\n');
    const windows = parseAgyUsageOutput(text);
    expect(windows).toHaveLength(2);
    expect(windows[0].remainingPercent).toBe(42);
    expect(windows[1].remainingPercent).toBe(35);
    expect(classifyQuotaRisk(windows)).toEqual({ risk: 'moderate', minRemainingPercent: 35 });
  });

  it('classifies healthy, moderate, low, exhausted, and unknown risk levels accurately', () => {
    expect(classifyQuotaRisk([])).toEqual({ risk: 'unknown', minRemainingPercent: null });
    expect(classifyQuotaRisk([{ id: 'a', label: 'A', remainingPercent: 80 }])).toEqual({ risk: 'healthy', minRemainingPercent: 80 });
    expect(classifyQuotaRisk([{ id: 'a', label: 'A', remainingPercent: 45 }])).toEqual({ risk: 'moderate', minRemainingPercent: 45 });
    expect(classifyQuotaRisk([{ id: 'a', label: 'A', remainingPercent: 60, status: 'allowed_warning' }])).toEqual({ risk: 'low', minRemainingPercent: 60 });
    expect(classifyQuotaRisk([{ id: 'a', label: 'A', remainingPercent: 4 }])).toEqual({ risk: 'exhausted', minRemainingPercent: 4 });
    expect(classifyQuotaRisk([{ id: 'a', label: 'A', remainingPercent: null, status: 'rejected' }])).toEqual({ risk: 'exhausted', minRemainingPercent: 0 });
  });

  it('parses Claude Code stream-json rate_limit_event payloads', () => {
    const futureEpochSec = Math.floor((Date.now() + 3600_000) / 1000);
    const windows = parseClaudeRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning',
        rateLimitType: 'five_hour',
        utilization: 0.82,
        resetsAt: futureEpochSec,
      },
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      id: 'five_hour',
      remainingPercent: 18,
      status: 'allowed_warning',
    });
    expect(windows[0].resetAt).toBe(new Date(futureEpochSec * 1000).toISOString());
  });

  it('parses real Claude Code rate_limit_info.unifiedWindows for healthy, moderate, and low quota', () => {
    const futureEpochSec = Math.floor((Date.now() + 3600_000) / 1000);

    const healthyWindows = parseClaudeRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        rateLimitType: 'five_hour',
        resetsAt: futureEpochSec,
        unifiedWindows: {
          five_hour: { utilization: 0.34 },
          seven_day: { utilization: 0.05 },
        },
      },
    });
    expect(healthyWindows).toHaveLength(2);
    expect(healthyWindows.find(w => w.id === 'five_hour')).toMatchObject({
      remainingPercent: 66,
      status: 'allowed',
      resetAt: new Date(futureEpochSec * 1000).toISOString(),
    });
    expect(healthyWindows.find(w => w.id === 'seven_day')).toMatchObject({
      remainingPercent: 95,
    });
    expect(classifyQuotaRisk(healthyWindows)).toEqual({ risk: 'healthy', minRemainingPercent: 66 });

    const moderateWindows = parseClaudeRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        rateLimitType: 'five_hour',
        resetsAt: futureEpochSec,
        unifiedWindows: {
          five_hour: { utilization: 0.58 },
          seven_day: { utilization: 0.12 },
        },
      },
    });
    expect(classifyQuotaRisk(moderateWindows)).toEqual({ risk: 'moderate', minRemainingPercent: 42 });

    const lowWindows = parseClaudeRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        rateLimitType: 'five_hour',
        resetsAt: futureEpochSec,
        unifiedWindows: {
          five_hour: { utilization: 0.82 },
          seven_day: { utilization: 0.15 },
        },
      },
    });
    expect(classifyQuotaRisk(lowWindows)).toEqual({ risk: 'low', minRemainingPercent: 18 });
  });

  it('evaluates agy quota risk only against the Gemini group when 3P Claude/GPT groups are also present', async () => {
    const mockAgy = makeExecutableScript(
      'mock-agy-groups',
      `
process.stdout.write(JSON.stringify({
  command: {
    data: {
      groups: [
        {
          name: 'Gemini',
          buckets: [
            { id: 'gemini-5h', remaining_fraction: 0.87, reset_time: '2026-12-22T23:00:00Z' },
            { id: 'gemini-weekly', remaining_fraction: 0.95, reset_time: '2026-12-28T00:00:00Z' },
          ],
        },
        {
          name: 'Claude / GPT',
          buckets: [
            { id: '3p-5h', remaining_fraction: 0.0, reset_time: '2026-12-22T23:00:00Z' },
            { id: '3p-weekly', remaining_fraction: 0.02, reset_time: '2026-12-28T00:00:00Z' },
          ],
        },
      ],
    },
  },
}));
`,
    );

    const report = await checkAntigravityQuota({ executable: mockAgy, forceRefresh: true });
    expect(report.risk).toBe('healthy');
    expect(report.minRemainingPercent).toBe(87);
    expect(report.windows).toHaveLength(2);
    expect(report.windows.every(w => /gemini/i.test(w.id))).toBe(true);

    // Direct helper check: falls back to all windows when no Gemini group label is present.
    const generic = filterAntigravityGeminiWindows([{ id: '5h', label: '5h', remainingPercent: 20 }]);
    expect(generic).toHaveLength(1);
  });
});

describe('Antigravity & Claude Code quota checkers', () => {
  it('runs agy usage --json, caches result, and supports forceRefresh', async () => {
    const countFile = path.join(tmpDir, 'agy-count.txt');
    const mockAgy = makeExecutableScript(
      'mock-agy',
      `
const fs = require('fs');
const countFile = ${JSON.stringify(countFile)};
const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) + 1 : 1;
fs.writeFileSync(countFile, String(n));
if (process.argv.includes('usage')) {
  process.stdout.write(JSON.stringify({
    command: { data: { groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', remaining_fraction: n === 1 ? 0.65 : 0.22 }] }] } }
  }));
}
`,
    );

    const first = await checkAntigravityQuota({ executable: mockAgy });
    expect(first.available).toBe(true);
    expect(first.source).toBe('live');
    expect(first.risk).toBe('healthy');
    expect(first.minRemainingPercent).toBe(65);

    const cached = await checkAntigravityQuota({ executable: mockAgy });
    expect(cached.source).toBe('cache');
    expect(cached.minRemainingPercent).toBe(65);
    expect(fs.readFileSync(countFile, 'utf8')).toBe('1');

    const refreshed = await checkAntigravityQuota({ executable: mockAgy, forceRefresh: true });
    expect(refreshed.source).toBe('live');
    expect(refreshed.risk).toBe('low');
    expect(refreshed.minRemainingPercent).toBe(22);
    expect(fs.readFileSync(countFile, 'utf8')).toBe('2');
  });

  it('persists Claude Code rate-limit telemetry, drops expired windows, and supports live probe', async () => {
    const cacheRoot = path.join(tmpDir, 'cache');
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();

    recordClaudeCodeRateLimit({
      type: 'rate_limit_event',
      rate_limits: {
        five_hour: { utilization: 0.9, status: 'allowed_warning', resets_at: pastIso },
        seven_day: { utilization: 0.3, status: 'allowed', resets_at: futureIso },
      },
    }, cacheRoot);

    const read = readCachedClaudeCodeQuota(cacheRoot);
    expect(read?.windows.map(w => w.id)).toEqual(['seven_day']);
    expect(read?.windows[0].remainingPercent).toBe(70);

    const mockClaude = makeExecutableScript(
      'mock-claude',
      `
process.stdin.resume();
process.stdin.on('end', () => {
  const futureIso = new Date(Date.now() + 7200000).toISOString();
  process.stdout.write(JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.86, resetsAt: futureIso }
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', result: 'OK', is_error: false }) + '\\n');
});
`,
    );

    const probed = await checkClaudeCodeQuota({
      executable: mockClaude,
      cacheRoot,
      forceProbe: true,
    });
    expect(probed.available).toBe(true);
    expect(probed.source).toBe('live');
    expect(probed.risk).toBe('low');
    expect(probed.minRemainingPercent).toBe(14);
  });

  it('automatically captures Claude Code rate_limit_event telemetry during a subagent run', async () => {
    const cacheRoot = path.join(tmpDir, 'runtime-cache');
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const mockClaude = makeExecutableScript(
      'mock-claude-run',
      `
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'system', session_id: 'cc-quota-sess-1' }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4, resetsAt: ${JSON.stringify(futureIso)} }
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }] } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', result: 'Done', is_error: false }) + '\\n');
});
`,
    );

    const runtime = new ClaudeCodeSubagentRuntime({
      executable: mockClaude,
      quotaCacheRoot: cacheRoot,
    });
    const handle = await runtime.spawn({
      id: 'sub-1',
      parentId: 'root-1',
      rootId: 'root-1',
      depth: 1,
      summary: 'Telemetry check',
      workspacePath: tmpDir,
      provider: 'claude-code',
      model: CLAUDE_CODE_MODEL_ID,
      systemPrompt: '',
      allowedTools: [],
      redactSecrets: false,
      onRpc: async () => ({ content: '', preview: '', error: false }),
    });

    const result = await handle.sendTurn('hello');
    handle.dispose();
    expect(result.error).toBeUndefined();

    const report = await checkClaudeCodeQuota({ executable: mockClaude, cacheRoot });
    expect(report.source).toBe('telemetry');
    expect(report.risk).toBe('healthy');
    expect(report.minRemainingPercent).toBe(60);

    // Rate-limit error recording marks Claude Code exhausted and parses "resets 3pm" (no "at").
    const t0 = Date.now();
    expect(recordClaudeCodeRateLimitError("You've hit your limit · resets 3pm", cacheRoot, t0)).toBe(true);
    const exhausted = await checkClaudeCodeQuota({ executable: mockClaude, cacheRoot });
    expect(exhausted.risk).toBe('exhausted');
    expect(exhausted.minRemainingPercent).toBe(0);
    expect(exhausted.windows[0]?.resetAt).toBe('3pm');

    // Unparseable resetAt ("3pm") expires after >6 hours instead of sticking forever.
    const sevenHoursLater = t0 + 7 * 60 * 60 * 1000;
    expect(readCachedClaudeCodeQuota(cacheRoot, sevenHoursLater)).toBeNull();

    // Real limit-hit order: rejected rate_limit_event with exact resetAt, THEN error result.
    // The trailing error must NOT overwrite the exact rejected window or its ISO resetAt.
    const twoHoursSec = Math.floor((t0 + 2 * 60 * 60 * 1000) / 1000);
    const exactResetIso = new Date(twoHoursSec * 1000).toISOString();
    recordClaudeCodeRateLimit({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'rejected',
        rateLimitType: 'five_hour',
        resetsAt: twoHoursSec,
        unifiedWindows: {
          five_hour: { utilization: 1.0 },
          seven_day: { utilization: 0.2 },
        },
      },
    }, cacheRoot, t0 + 500);
    expect(recordClaudeCodeRateLimitError("You've hit your limit · resets 3pm", cacheRoot, t0 + 600)).toBe(true);

    const afterError = await checkClaudeCodeQuota({ executable: mockClaude, cacheRoot });
    expect(afterError.risk).toBe('exhausted');
    expect(afterError.windows.find(w => w.id === 'five_hour')).toMatchObject({
      status: 'rejected',
      remainingPercent: 0,
      resetAt: exactResetIso,
    });
    expect(afterError.windows.some(w => w.id === 'rate-limit')).toBe(false);
    expect(afterError.detail).toContain('hit your limit');

    // A subsequent allowed rate_limit_event clears the rejected state immediately.
    recordClaudeCodeRateLimit({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        rateLimitType: 'five_hour',
        resetsAt: Math.floor((t0 + 3600_000) / 1000),
        unifiedWindows: {
          five_hour: { utilization: 0.34 },
          seven_day: { utilization: 0.05 },
        },
      },
    }, cacheRoot, t0 + 1000);

    const recovered = await checkClaudeCodeQuota({ executable: mockClaude, cacheRoot });
    expect(recovered.risk).toBe('healthy');
    expect(recovered.minRemainingPercent).toBe(66);
    expect(recovered.windows.some(w => w.id === 'rate-limit')).toBe(false);
  });
});

describe('Parent prompt guidance & check_cli_quota tool', () => {
  it('injects Optimize Subscription Usage strategy (prefer subscription first, pad with local, confirm on explicit request)', () => {
    const promptOn = buildParentSubagentGuidance({
      maxDepth: 2,
      maxSubagents: 10,
      allowedModels: ['gemini-4-hydrogen', ANTIGRAVITY_MODEL_ID, CLAUDE_CODE_MODEL_ID],
      autoApproveAll: true,
      optimizeSubscriptionUsage: true,
      cliQuota: {
        antigravity: {
          provider: 'antigravity',
          available: true,
          risk: 'low',
          minRemainingPercent: 15,
          summary: 'Antigravity CLI (agy): LOW (15% min remaining — Gemini (gemini 5h): 15% left)',
          windows: [{ id: 'g5h', label: 'Gemini (gemini 5h)', remainingPercent: 15 }],
          source: 'live',
          checkedAt: Date.now(),
        },
        claudeCode: {
          provider: 'claude-code',
          available: true,
          risk: 'healthy',
          minRemainingPercent: 85,
          summary: 'Claude Code CLI: HEALTHY (85% min remaining — five hour: 85% left)',
          windows: [{ id: '5h', label: 'five hour', remainingPercent: 85 }],
          source: 'telemetry',
          checkedAt: Date.now(),
        },
      },
    }, 0);

    expect(promptOn).toContain('Optimize Subscription Usage');
    expect(promptOn).toMatch(/minimize pay-as-you-go API token spend/i);
    expect(promptOn).toMatch(/prefer delegating to the subscription CLI subagent/i);
    expect(promptOn).toMatch(/when the subtask fits a CLI runtime/i);
    expect(promptOn).toMatch(/no nested subagent forking, no direct plan step updates/i);
    expect(promptOn).toContain('15% min remaining');
    expect(promptOn).toContain('85% min remaining');
    expect(promptOn).toMatch(/1 or more API-billed `local` subagents/i);
    expect(promptOn).toMatch(/STOP and confirm with the user first/i);

    const promptOff = buildParentSubagentGuidance({
      maxDepth: 2,
      maxSubagents: 10,
      allowedModels: ['gemini-4-hydrogen', ANTIGRAVITY_MODEL_ID, CLAUDE_CODE_MODEL_ID],
      autoApproveAll: true,
      optimizeSubscriptionUsage: false,
    }, 0);
    expect(promptOff).not.toContain('Optimize Subscription Usage');

    // Static prompt path (no pre-fetched cliQuota) stays prompt-cache-stable while requiring check_cli_quota.
    const promptStatic = buildParentSubagentGuidance({
      maxDepth: 2,
      maxSubagents: 10,
      allowedModels: ['gemini-4-hydrogen', ANTIGRAVITY_MODEL_ID, CLAUDE_CODE_MODEL_ID],
      autoApproveAll: true,
      optimizeSubscriptionUsage: true,
    }, 0);
    expect(promptStatic).toContain('Optimize Subscription Usage');
    expect(promptStatic).toContain('MUST** call `check_cli_quota` first');
  });

  it('forwards every orchestration tool (including check_cli_quota) through subagentWorker RPC_TOOLS', () => {
    for (const tool of SUBAGENT_ORCHESTRATION_TOOLS) {
      expect(RPC_TOOLS.has(tool)).toBe(true);
    }
  });

  it('executes check_cli_quota via SubagentManager and excludes it from leaf subagents', async () => {
    const cacheRoot = path.join(tmpDir, 'mgr-cache');
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    recordClaudeCodeRateLimit({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.88, resetsAt: futureIso },
    }, cacheRoot);

    const mockAgy = makeExecutableScript(
      'mock-agy-mgr',
      `process.stdout.write(JSON.stringify({ buckets: [{ id: '5h', remaining_fraction: 0.12 }] }));`,
    );
    const mockClaude = makeExecutableScript('mock-claude-mgr', `process.exit(0);`);

    const manager = new SubagentManager({
      rootConversationId: 'root-quota-1',
      workspacePath: tmpDir,
      cacheRoot,
      config: {
        maxDepth: 2,
        maxSubagents: 5,
        allowedModels: ['gemini-4-hydrogen', ANTIGRAVITY_MODEL_ID, CLAUDE_CODE_MODEL_ID],
        autoApproveAll: true,
        optimizeSubscriptionUsage: true,
      },
      allToolNames: Object.keys(TOOL_SCHEMAS),
      redactSecrets: false,
      quotaOptions: { agyExecutable: mockAgy, claudeExecutable: mockClaude, cacheRoot },
    });

    const toolRes = await manager.executeToolForAgent('root-quota-1', 0, 'check_cli_quota', {});
    manager.dispose();

    expect(toolRes.error).toBe(false);
    expect(toolRes.preview).toContain('agy: 12% (low)');
    expect(toolRes.preview).toContain('claude-code: 12% (low)');
    const parsed = JSON.parse(toolRes.content);
    expect(parsed.optimizeSubscriptionUsageEnabled).toBe(true);
    expect(parsed.quota.antigravity.risk).toBe('low');
    expect(parsed.quota.claudeCode.risk).toBe('low');
    expect(parsed.recommendation).toMatch(/pad or overflow with 1 or more API-billed local subagents/i);
    expect(buildQuotaRecommendation(parsed.quota)).toMatch(/confirm with the user/i);

    // Leaf / CLI runtimes that cannot fork must NOT receive check_cli_quota.
    const leafTools = computeAllowedSubagentTools(Object.keys(TOOL_SCHEMAS), RUNTIME_CAPABILITIES.local, 2, 2);
    expect(leafTools).not.toContain('check_cli_quota');
    const parentChildTools = computeAllowedSubagentTools(Object.keys(TOOL_SCHEMAS), RUNTIME_CAPABILITIES.local, 1, 2);
    expect(parentChildTools).toContain('check_cli_quota');
  });
});

