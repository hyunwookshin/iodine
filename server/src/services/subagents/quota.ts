import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildSanitizedAgyEnv, resolveAgyExecutable } from './antigravity/binary';
import { buildSanitizedClaudeEnv, resolveClaudeExecutable } from './claudeCode/binary';
import { ANTIGRAVITY_MODEL_ID, CLAUDE_CODE_MODEL_ID } from './types';

export type QuotaRiskLevel = 'healthy' | 'moderate' | 'low' | 'exhausted' | 'unknown';
export type QuotaProvider = 'antigravity' | 'claude-code';

export interface QuotaWindow {
  id: string;
  label: string;
  /** Remaining percentage in [0, 100], rounded to nearest integer. */
  remainingPercent: number | null;
  /** Provider-reported status (e.g. 'allowed', 'allowed_warning', 'rejected'). */
  status?: string;
  /** ISO-8601 reset timestamp or human-readable reset string if provided. */
  resetAt?: string;
  /** Epoch ms when this window reading was observed (used for staleness expiry). */
  observedAt?: number;
}

export interface CliQuotaReport {
  provider: QuotaProvider;
  available: boolean;
  risk: QuotaRiskLevel;
  /** Lowest numeric remaining percentage across windows (0–100), or null when unknown. */
  minRemainingPercent: number | null;
  summary: string;
  windows: QuotaWindow[];
  source: 'live' | 'cache' | 'telemetry' | 'unavailable';
  checkedAt: number;
  detail?: string;
}

export interface CliQuotaSnapshot {
  antigravity?: CliQuotaReport;
  claudeCode?: CliQuotaReport;
}

const AGY_CACHE_TTL_MS = 60_000;
const CLAUDE_TELEMETRY_STALE_MS = 6 * 60 * 60 * 1000; // 6 hours max age when no resetAt is known

const agyMemoryCache = new Map<string, { report: CliQuotaReport; expiresAt: number }>();

/** Clears in-memory quota caches (used by tests and explicit refreshes). */
export function clearQuotaCaches(): void {
  agyMemoryCache.clear();
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeResetAt(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Heuristic: values < 10^12 are epoch seconds; larger values are epoch ms.
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return undefined;
}

function parseResetAtMs(resetAt: string | undefined): number | null {
  if (!resetAt) return null;
  const parsed = Date.parse(resetAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function isWindowExpired(w: QuotaWindow, fallbackObservedAt: number, now = Date.now()): boolean {
  const resetMs = parseResetAtMs(w.resetAt);
  if (resetMs !== null) {
    return resetMs <= now;
  }
  // Missing OR unparseable resetAt (e.g. "3pm"): expire after CLAUDE_TELEMETRY_STALE_MS from when this window was observed.
  const observedAt = typeof w.observedAt === 'number' && Number.isFinite(w.observedAt)
    ? w.observedAt
    : fallbackObservedAt;
  return now - observedAt > CLAUDE_TELEMETRY_STALE_MS;
}

const NON_GEMINI_GROUP_RE = /\b(3p|claude|gpt|openai|anthropic)\b/i;

/**
 * Antigravity CLI subagents only run Gemini models, so quota risk must be evaluated against
 * the Gemini group rather than 3P (Claude/GPT) buckets when Gemini windows are present.
 */
export function filterAntigravityGeminiWindows(windows: readonly QuotaWindow[]): QuotaWindow[] {
  const geminiWindows = windows.filter(w => {
    const haystack = `${w.id} ${w.label}`;
    return /gemini/i.test(haystack) && !NON_GEMINI_GROUP_RE.test(haystack);
  });
  return geminiWindows.length > 0 ? geminiWindows : [...windows];
}

function humanizeWindowLabel(id: string, groupName?: string): string {
  const cleaned = id.replace(/[_-]+/g, ' ').trim();
  if (groupName && groupName.trim() && !cleaned.toLowerCase().includes(groupName.trim().toLowerCase())) {
    return `${groupName.trim()} (${cleaned})`;
  }
  return cleaned || groupName?.trim() || 'quota';
}

export function classifyQuotaRisk(windows: readonly QuotaWindow[]): {
  risk: QuotaRiskLevel;
  minRemainingPercent: number | null;
} {
  if (windows.length === 0) {
    return { risk: 'unknown', minRemainingPercent: null };
  }

  let minRemaining: number | null = null;
  let hasRejected = false;
  let hasWarning = false;
  let hasAllowed = false;

  for (const w of windows) {
    const status = (w.status ?? '').toLowerCase();
    if (status === 'rejected' || status === 'exhausted' || status === 'rate_limited' || status === 'blocked') {
      hasRejected = true;
    } else if (status === 'allowed_warning' || status === 'warning' || status === 'low') {
      hasWarning = true;
    } else if (status === 'allowed' || status === 'ok' || status === 'healthy') {
      hasAllowed = true;
    }

    if (typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent)) {
      const clamped = clampPercent(w.remainingPercent);
      minRemaining = minRemaining === null ? clamped : Math.min(minRemaining, clamped);
    }
  }

  if (hasRejected || (minRemaining !== null && minRemaining <= 5)) {
    return { risk: 'exhausted', minRemainingPercent: minRemaining ?? 0 };
  }
  if (hasWarning || (minRemaining !== null && minRemaining <= 25)) {
    return { risk: 'low', minRemainingPercent: minRemaining };
  }
  if (minRemaining !== null && minRemaining <= 50) {
    return { risk: 'moderate', minRemainingPercent: minRemaining };
  }
  if (minRemaining !== null || hasAllowed) {
    return { risk: 'healthy', minRemainingPercent: minRemaining };
  }
  return { risk: 'unknown', minRemainingPercent: null };
}

function summarizeWindows(providerLabel: string, risk: QuotaRiskLevel, minRemainingPercent: number | null, windows: readonly QuotaWindow[]): string {
  const riskLabel = risk.toUpperCase();
  if (windows.length === 0) {
    return `${providerLabel}: ${riskLabel} (no quota data available)`;
  }
  const parts = windows.slice(0, 4).map(w => {
    const pct = w.remainingPercent !== null ? `${w.remainingPercent}% left` : (w.status ?? 'unknown');
    const reset = w.resetAt ? `, resets ${w.resetAt}` : '';
    return `${w.label}: ${pct}${reset}`;
  });
  const headline = minRemainingPercent !== null ? `${minRemainingPercent}% min remaining` : riskLabel;
  return `${providerLabel}: ${riskLabel} (${headline} — ${parts.join('; ')})`;
}

function extractRemainingPercentFromRecord(rec: Record<string, unknown>): number | null {
  const num = (k: string): number | null => {
    const v = rec[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };

  const remFraction = num('remaining_fraction') ?? num('remainingFraction');
  if (remFraction !== null) {
    return clampPercent(remFraction <= 1 ? remFraction * 100 : remFraction);
  }

  const remPercent = num('remaining_percent') ?? num('remainingPercent') ?? num('remainingPercentage') ?? num('remaining');
  if (remPercent !== null) {
    return clampPercent(remPercent);
  }

  const util = num('utilization') ?? num('used_fraction') ?? num('usedFraction');
  if (util !== null) {
    return clampPercent(util <= 1 ? (1 - util) * 100 : 100 - util);
  }

  const usedPercent = num('used_percent') ?? num('usedPercent') ?? num('usedPercentage') ?? num('percent_used') ?? num('percentUsed');
  if (usedPercent !== null) {
    return clampPercent(100 - usedPercent);
  }

  const remainingUnits = num('remaining_tokens') ?? num('remaining_requests') ?? num('remaining_quota');
  const limitUnits = num('limit_tokens') ?? num('limit_requests') ?? num('total_quota') ?? num('limit');
  if (remainingUnits !== null && limitUnits !== null && limitUnits > 0) {
    return clampPercent((remainingUnits / limitUnits) * 100);
  }

  return null;
}

function parseBucketObject(raw: unknown, groupName?: string, fallbackId?: string): QuotaWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const idRaw = rec.id ?? rec.bucket_id ?? rec.bucketId ?? rec.name ?? rec.model_id ?? rec.modelId ?? rec.rateLimitType ?? rec.rate_limit_type ?? rec.window ?? fallbackId;
  const id = typeof idRaw === 'string' && idRaw.trim() ? idRaw.trim() : (fallbackId ?? 'default');
  const labelRaw = typeof rec.label === 'string' && rec.label.trim()
    ? rec.label.trim()
    : typeof rec.display_name === 'string' && rec.display_name.trim()
      ? rec.display_name.trim()
      : humanizeWindowLabel(id, groupName);
  const remainingPercent = extractRemainingPercentFromRecord(rec);
  const status = typeof rec.status === 'string' && rec.status.trim()
    ? rec.status.trim()
    : typeof rec.state === 'string' && rec.state.trim()
      ? rec.state.trim()
      : undefined;
  const resetAt = normalizeResetAt(
    rec.reset_time ?? rec.resetTime ?? rec.resets_at ?? rec.resetsAt ?? rec.reset_at ?? rec.resetAt,
  );

  if (remainingPercent === null && !status) return null;
  return {
    id: groupName ? `${groupName}:${id}` : id,
    label: labelRaw,
    remainingPercent,
    ...(status ? { status } : {}),
    ...(resetAt ? { resetAt } : {}),
  };
}

function tryParseJsonPayload(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Check for JSON object embedded after log lines or as NDJSON lines.
    const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
        try { return JSON.parse(lines[i]); } catch { /* continue */ }
      }
    }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { /* ignore */ }
    }
    return null;
  }
}

/**
 * Parses `agy usage --json` (or plain-text `agy usage`) stdout into normalized QuotaWindows.
 */
export function parseAgyUsageOutput(rawOutput: string): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  const seenIds = new Set<string>();
  const addWindow = (w: QuotaWindow | null) => {
    if (!w) return;
    if (seenIds.has(w.id)) return;
    seenIds.add(w.id);
    windows.push(w);
  };

  const parsed = tryParseJsonPayload(rawOutput);
  if (parsed && typeof parsed === 'object') {
    const root = parsed as Record<string, unknown>;
    const commandData = (root.command && typeof root.command === 'object'
      ? (root.command as Record<string, unknown>).data
      : undefined) ?? root.data ?? root;

    const visitContainer = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((item, idx) => addWindow(parseBucketObject(item, undefined, `window-${idx + 1}`)));
        return;
      }
      const obj = node as Record<string, unknown>;

      if (Array.isArray(obj.groups)) {
        for (const group of obj.groups) {
          if (!group || typeof group !== 'object') continue;
          const g = group as Record<string, unknown>;
          const gName = typeof g.name === 'string'
            ? g.name
            : typeof g.label === 'string'
              ? g.label
              : typeof g.id === 'string'
                ? g.id
                : undefined;
          const items = Array.isArray(g.buckets) ? g.buckets
            : Array.isArray(g.windows) ? g.windows
              : Array.isArray(g.quotas) ? g.quotas
                : null;
          if (items) {
            items.forEach((b, idx) => addWindow(parseBucketObject(b, gName, `bucket-${idx + 1}`)));
          } else {
            addWindow(parseBucketObject(g, undefined, gName));
          }
        }
      }

      for (const arrayKey of ['buckets', 'windows', 'quotas', 'models', 'limits']) {
        const arr = obj[arrayKey];
        if (Array.isArray(arr)) {
          arr.forEach((item, idx) => addWindow(parseBucketObject(item, undefined, `${arrayKey}-${idx + 1}`)));
        }
      }

      if (windows.length === 0) {
        addWindow(parseBucketObject(obj, undefined, 'antigravity'));
      }
    };

    visitContainer(commandData);
  }

  if (windows.length > 0) return windows;

  // Plain-text fallback (e.g. `Gemini 5h: 72% remaining (resets 14:30)` or `80% used`)
  const lines = rawOutput.split(/\r?\n/);
  let idx = 0;
  for (const line of lines) {
    const remMatch = line.match(/(\d+(?:\.\d+)?)\s*%\s*(?:remaining|left)/i);
    const usedMatch = !remMatch ? line.match(/(\d+(?:\.\d+)?)\s*%\s*(?:used|utilized)/i) : null;
    if (!remMatch && !usedMatch) continue;
    idx += 1;
    const pct = remMatch
      ? clampPercent(parseFloat(remMatch[1]))
      : clampPercent(100 - parseFloat(usedMatch![1]));
    const labelPart = line.split(/[:|-]/)[0]?.trim();
    const label = labelPart && labelPart.length <= 48 && !/\d+%/.test(labelPart)
      ? labelPart
      : `Window ${idx}`;
    const resetMatch = line.match(/resets?\s*(?:at|in)?\s*([^,)\]]+)/i);
    addWindow({
      id: `text-${idx}`,
      label,
      remainingPercent: pct,
      ...(resetMatch?.[1]?.trim() ? { resetAt: resetMatch[1].trim() } : {}),
    });
  }

  return windows;
}

function runQuickCli(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(
      executable,
      args,
      { env, timeout: timeoutMs, maxBuffer: 512 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? (err ? err.message : '')),
        });
      },
    );
  });
}

/**
 * Checks remaining Antigravity CLI (`agy`) quota via the official `agy usage --json` subcommand.
 * Results are cached in memory for 60 seconds unless `forceRefresh` is true.
 */
export async function checkAntigravityQuota(options: {
  forceRefresh?: boolean;
  executable?: string;
  timeoutMs?: number;
} = {}): Promise<CliQuotaReport> {
  const now = Date.now();
  const resolved = resolveAgyExecutable(options.executable);
  if (!resolved) {
    return {
      provider: 'antigravity',
      available: false,
      risk: 'unknown',
      minRemainingPercent: null,
      summary: 'Antigravity CLI (agy): unavailable (not installed)',
      windows: [],
      source: 'unavailable',
      checkedAt: now,
      detail: 'Antigravity CLI (agy) was not found on PATH or in ~/.gemini/bin.',
    };
  }

  const cached = agyMemoryCache.get(resolved);
  if (!options.forceRefresh && cached && cached.expiresAt > now) {
    return { ...cached.report, source: 'cache' };
  }

  const res = await runQuickCli(resolved, ['usage', '--json'], buildSanitizedAgyEnv(), options.timeoutMs ?? 8000);
  const allWindows = parseAgyUsageOutput(res.stdout || res.stderr);
  const windows = filterAntigravityGeminiWindows(allWindows);

  if (windows.length === 0) {
    const detail = (res.stderr || res.stdout).trim().split(/\r?\n/).slice(-3).join(' ').trim()
      || 'Could not read Antigravity quota from `agy usage --json`.';
    return {
      provider: 'antigravity',
      available: res.ok,
      risk: 'unknown',
      minRemainingPercent: null,
      summary: res.ok
        ? 'Antigravity CLI (agy): UNKNOWN (no quota windows reported)'
        : 'Antigravity CLI (agy): unavailable (quota check failed)',
      windows: [],
      source: 'unavailable',
      checkedAt: now,
      detail,
    };
  }

  const { risk, minRemainingPercent } = classifyQuotaRisk(windows);
  const report: CliQuotaReport = {
    provider: 'antigravity',
    available: true,
    risk,
    minRemainingPercent,
    summary: summarizeWindows('Antigravity CLI (agy)', risk, minRemainingPercent, windows),
    windows,
    source: 'live',
    checkedAt: now,
  };
  agyMemoryCache.set(resolved, { report, expiresAt: now + AGY_CACHE_TTL_MS });
  return report;
}

// ── Claude Code quota telemetry (strictly sanctioned stream-json events) ─────

interface PersistedClaudeQuota {
  updatedAt: number;
  windows: QuotaWindow[];
  detail?: string;
}

function getClaudeQuotaCachePath(cacheRoot?: string): string {
  const root = cacheRoot ?? path.join(os.homedir(), '.iodine');
  return path.join(root, 'claude-code-quota.json');
}

/**
 * Extracts normalized QuotaWindows from a Claude Code `stream-json` event
 * (`rate_limit_event`, `rate_limit_info`, or `rate_limits`).
 */
export function parseClaudeRateLimitEvent(evt: Record<string, unknown>): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  const seen = new Set<string>();
  const push = (w: QuotaWindow | null) => {
    if (!w || seen.has(w.id)) return;
    seen.add(w.id);
    out.push(w);
  };

  const info = evt.rate_limit_info ?? evt.rateLimitInfo;
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    const rec = info as Record<string, unknown>;
    const primaryType = typeof rec.rateLimitType === 'string' && rec.rateLimitType.trim()
      ? rec.rateLimitType.trim()
      : typeof rec.rate_limit_type === 'string' && rec.rate_limit_type.trim()
        ? rec.rate_limit_type.trim()
        : undefined;
    const parentStatus = typeof rec.status === 'string' && rec.status.trim() ? rec.status.trim() : undefined;
    const parentResetAt = normalizeResetAt(
      rec.reset_time ?? rec.resetTime ?? rec.resets_at ?? rec.resetsAt ?? rec.reset_at ?? rec.resetAt,
    );

    // Real Claude Code events report per-window utilization under `rate_limit_info.unifiedWindows`.
    const unified = rec.unifiedWindows ?? rec.unified_windows;
    if (unified && typeof unified === 'object' && !Array.isArray(unified)) {
      for (const [key, val] of Object.entries(unified as Record<string, unknown>)) {
        const w = parseBucketObject(val, undefined, key);
        if (!w) continue;
        const matchesPrimary = !primaryType || key === primaryType;
        if (matchesPrimary) {
          if (!w.status && parentStatus) w.status = parentStatus;
          if (!w.resetAt && parentResetAt) w.resetAt = parentResetAt;
        }
        push(w);
      }
    }

    if (out.length === 0) {
      push(parseBucketObject(rec, undefined, primaryType ?? 'claude-code'));
    }
  }

  const topUnified = evt.unifiedWindows ?? evt.unified_windows;
  if (out.length === 0 && topUnified && typeof topUnified === 'object' && !Array.isArray(topUnified)) {
    for (const [key, val] of Object.entries(topUnified as Record<string, unknown>)) {
      push(parseBucketObject(val, undefined, key));
    }
  }

  const limits = evt.rate_limits ?? evt.rateLimits;
  if (Array.isArray(limits)) {
    limits.forEach((item, idx) => push(parseBucketObject(item, undefined, `limit-${idx + 1}`)));
  } else if (limits && typeof limits === 'object') {
    for (const [key, val] of Object.entries(limits as Record<string, unknown>)) {
      push(parseBucketObject(val, undefined, key));
    }
  }

  if (out.length === 0 && evt.type === 'rate_limit_event') {
    push(parseBucketObject(evt, undefined, 'claude-code'));
  }

  return out;
}

function readRawClaudeQuotaFile(cacheRoot?: string): PersistedClaudeQuota | null {
  try {
    const filePath = getClaudeQuotaCachePath(cacheRoot);
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as PersistedClaudeQuota;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.windows)) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeRawClaudeQuotaFile(data: PersistedClaudeQuota, cacheRoot?: string): void {
  try {
    const filePath = getClaudeQuotaCachePath(cacheRoot);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmp, filePath);
  } catch {
    // Best-effort telemetry cache persistence; never crash a subagent turn.
  }
}

function isRejectedWindow(w: QuotaWindow): boolean {
  const status = (w.status ?? '').toLowerCase();
  return status === 'rejected' || status === 'exhausted' || status === 'rate_limited' || status === 'blocked';
}

/**
 * Persists rate-limit telemetry observed on Claude Code's `stream-json` output.
 * Returns the parsed windows if any were recorded.
 */
export function recordClaudeCodeRateLimit(
  evt: Record<string, unknown>,
  cacheRoot?: string,
  now = Date.now(),
): QuotaWindow[] {
  const incoming = parseClaudeRateLimitEvent(evt);
  if (incoming.length === 0) return [];

  const incomingHasAllowed = incoming.some(
    w => !isRejectedWindow(w) && (w.remainingPercent === null || w.remainingPercent > 5),
  );

  const existing = readRawClaudeQuotaFile(cacheRoot);
  const merged = new Map<string, QuotaWindow>();

  if (existing) {
    for (const w of existing.windows) {
      const preserved: QuotaWindow = w.observedAt !== undefined ? w : { ...w, observedAt: existing.updatedAt };
      if (isWindowExpired(preserved, existing.updatedAt, now)) continue;
      // Any structured rate_limit_event supersedes the synthetic fallback 'rate-limit' error entry.
      if (preserved.id === 'rate-limit') continue;
      // Once a fresh allowed event arrives, also clear any prior rejected structured windows.
      if (incomingHasAllowed && isRejectedWindow(preserved)) continue;
      merged.set(preserved.id, preserved);
    }
  }
  for (const w of incoming) {
    merged.set(w.id, { ...w, observedAt: now });
  }

  writeRawClaudeQuotaFile(
    {
      updatedAt: now,
      windows: Array.from(merged.values()),
    },
    cacheRoot,
  );
  return incoming;
}

const RATE_LIMIT_ERROR_RE = /\b(rate[ -]?limit|usage limit|quota exceeded|hit your limit|429|too many requests)\b/i;

/**
 * Records an exhausted quota state if a Claude Code error message clearly indicates
 * rate limiting or subscription quota exhaustion.
 * If a fresh rejected `rate_limit_event` with exact window/reset metadata is already cached
 * (the normal order when Claude Code hits a limit), preserves those exact windows and reset
 * timestamps rather than overwriting them with a synthetic entry.
 */
export function recordClaudeCodeRateLimitError(
  errorMessage: string,
  cacheRoot?: string,
  now = Date.now(),
): boolean {
  if (!errorMessage || !RATE_LIMIT_ERROR_RE.test(errorMessage)) return false;
  const detail = errorMessage.trim().slice(0, 300);

  const existing = readCachedClaudeCodeQuota(cacheRoot, now);
  if (existing && existing.windows.some(w => isRejectedWindow(w))) {
    writeRawClaudeQuotaFile(
      {
        updatedAt: existing.updatedAt,
        windows: existing.windows,
        detail,
      },
      cacheRoot,
    );
    return true;
  }

  const resetMatch = errorMessage.match(/\bresets?\s+(?:(?:at|in)\s+)?([^\n.;]+)/i);
  const window: QuotaWindow = {
    id: 'rate-limit',
    label: 'Claude Code rate limit',
    remainingPercent: 0,
    status: 'rejected',
    observedAt: now,
    ...(resetMatch?.[1]?.trim() ? { resetAt: resetMatch[1].trim() } : {}),
  };
  writeRawClaudeQuotaFile(
    {
      updatedAt: now,
      windows: [window],
      detail,
    },
    cacheRoot,
  );
  return true;
}

/**
 * Reads persisted Claude Code quota telemetry, dropping windows whose reset time has passed
 * or whose observation age exceeds the staleness window (including unparseable reset strings).
 */
export function readCachedClaudeCodeQuota(cacheRoot?: string, now = Date.now()): {
  updatedAt: number;
  windows: QuotaWindow[];
  detail?: string;
} | null {
  const raw = readRawClaudeQuotaFile(cacheRoot);
  if (!raw) return null;
  const activeWindows = raw.windows.filter(w => !isWindowExpired(w, raw.updatedAt, now));
  if (activeWindows.length === 0) return null;
  return {
    updatedAt: raw.updatedAt,
    windows: activeWindows,
    detail: raw.detail,
  };
}

/**
 * Runs a minimal, sanctioned `--no-session-persistence` Claude Code stream-json check
 * solely when explicitly requested by the user (e.g., clicking "Probe Claude Code" in Settings).
 */
async function probeClaudeCodeQuotaLive(
  executable: string,
  cacheRoot?: string,
  timeoutMs = 20_000,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise(resolve => {
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let resultError: string | undefined;

    const done = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      resolve({ ok, ...(error ? { error } : {}) });
    };

    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--max-turns', '1',
      '--tools', '',
    ];

    let child;
    try {
      child = spawn(executable, args, {
        env: buildSanitizedClaudeEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      done(false, err instanceof Error ? err.message : String(err));
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      done(false, 'Claude Code quota probe timed out.');
    }, timeoutMs);

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>;
        recordClaudeCodeRateLimit(evt, cacheRoot);
        if (evt.type === 'result' && evt.is_error === true) {
          const msg = typeof evt.result === 'string' ? evt.result : '';
          if (msg) {
            resultError = msg;
            recordClaudeCodeRateLimitError(msg, cacheRoot);
          }
        }
      } catch {
        // Ignore non-JSON lines.
      }
    };

    child.stdout?.on('data', chunk => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr?.on('data', chunk => {
      stderrBuf = (stderrBuf + chunk.toString()).slice(-2000);
    });

    child.once('error', err => {
      clearTimeout(timer);
      done(false, err.message);
    });

    child.once('close', code => {
      clearTimeout(timer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (resultError) {
        done(false, resultError);
      } else if (code !== 0) {
        const errText = stderrBuf.trim() || `Claude Code exited with code ${code}`;
        recordClaudeCodeRateLimitError(errText, cacheRoot);
        done(false, errText);
      } else {
        done(true);
      }
    });

    child.stdin?.on('error', () => {});
    try {
      child.stdin?.write('Reply OK');
      child.stdin?.end();
    } catch {
      // Handled by error/close listeners.
    }
  });
}

/**
 * Returns Claude Code quota status from persisted stream-json telemetry.
 * Only spawns `claude` when `forceProbe` is explicitly true (user-initiated refresh).
 */
export async function checkClaudeCodeQuota(options: {
  forceProbe?: boolean;
  executable?: string;
  cacheRoot?: string;
  timeoutMs?: number;
} = {}): Promise<CliQuotaReport> {
  const now = Date.now();
  const resolved = resolveClaudeExecutable(options.executable);
  if (!resolved) {
    return {
      provider: 'claude-code',
      available: false,
      risk: 'unknown',
      minRemainingPercent: null,
      summary: 'Claude Code CLI: unavailable (not installed)',
      windows: [],
      source: 'unavailable',
      checkedAt: now,
      detail: 'Claude Code CLI (claude) was not found on PATH or in ~/.local/bin.',
    };
  }

  let probeError: string | undefined;
  if (options.forceProbe) {
    const probe = await probeClaudeCodeQuotaLive(resolved, options.cacheRoot, options.timeoutMs ?? 20_000);
    if (!probe.ok) probeError = probe.error;
  }

  const cached = readCachedClaudeCodeQuota(options.cacheRoot, Date.now());
  if (!cached) {
    return {
      provider: 'claude-code',
      available: true,
      risk: 'unknown',
      minRemainingPercent: null,
      summary: 'Claude Code CLI: UNKNOWN (no recent rate-limit telemetry yet)',
      windows: [],
      source: 'unavailable',
      checkedAt: Date.now(),
      detail: probeError
        || 'Claude Code does not expose a zero-token CLI usage command. Iodine captures rate-limit telemetry automatically from Claude Code runs, or you can click "Probe Claude Code" in Settings.',
    };
  }

  const { risk, minRemainingPercent } = classifyQuotaRisk(cached.windows);
  return {
    provider: 'claude-code',
    available: true,
    risk,
    minRemainingPercent,
    summary: summarizeWindows('Claude Code CLI', risk, minRemainingPercent, cached.windows),
    windows: cached.windows,
    source: options.forceProbe ? 'live' : 'telemetry',
    checkedAt: cached.updatedAt,
    ...(cached.detail ? { detail: cached.detail } : {}),
  };
}

/**
 * Collects quota reports for whichever CLI runtimes (`antigravity`, `claude-code`) are enabled
 * in `allowedModels`. Never burns Claude Code tokens unless `probeClaudeCode` is explicitly true.
 */
export async function collectEnabledCliQuotas(
  allowedModels: readonly string[],
  options: {
    forceRefreshAntigravity?: boolean;
    probeClaudeCode?: boolean;
    agyExecutable?: string;
    claudeExecutable?: string;
    cacheRoot?: string;
    timeoutMs?: number;
  } = {},
): Promise<CliQuotaSnapshot> {
  const wantAgy = allowedModels.includes(ANTIGRAVITY_MODEL_ID);
  const wantClaude = allowedModels.includes(CLAUDE_CODE_MODEL_ID);

  const [antigravity, claudeCode] = await Promise.all([
    wantAgy
      ? checkAntigravityQuota({
        forceRefresh: options.forceRefreshAntigravity,
        executable: options.agyExecutable,
        timeoutMs: options.timeoutMs,
      })
      : Promise.resolve(undefined),
    wantClaude
      ? checkClaudeCodeQuota({
        forceProbe: options.probeClaudeCode,
        executable: options.claudeExecutable,
        cacheRoot: options.cacheRoot,
        timeoutMs: options.timeoutMs,
      })
      : Promise.resolve(undefined),
  ]);

  return {
    ...(antigravity ? { antigravity } : {}),
    ...(claudeCode ? { claudeCode } : {}),
  };
}

export function formatQuotaReportLine(report: CliQuotaReport): string {
  return report.detail && report.windows.length === 0
    ? `${report.summary} — ${report.detail}`
    : report.summary;
}

export function buildQuotaRecommendation(snapshot: CliQuotaSnapshot): string {
  const reports = [snapshot.antigravity, snapshot.claudeCode].filter(
    (r): r is CliQuotaReport => Boolean(r),
  );
  if (reports.length === 0) {
    return 'Neither Antigravity CLI nor Claude Code is enabled in allowed subagent models.';
  }

  const notes: string[] = [];
  for (const r of reports) {
    const name = r.provider === 'antigravity' ? 'Antigravity CLI' : 'Claude Code';
    if (r.risk === 'exhausted') {
      notes.push(`${name} subscription quota is EXHAUSTED (${r.minRemainingPercent ?? 0}% remaining) — overflow to API-billed local subagent(s) instead, or confirm with the user if they explicitly requested ${name}.`);
    } else if (r.risk === 'low') {
      notes.push(`${name} subscription quota is LOW (${r.minRemainingPercent !== null ? `${r.minRemainingPercent}%` : 'warning'}) — risky for medium/large tasks; pad or overflow with 1 or more API-billed local subagents, or confirm with the user if they explicitly requested ${name}.`);
    } else if (r.risk === 'moderate') {
      notes.push(`${name} subscription quota is MODERATE (${r.minRemainingPercent}% remaining) — prefer it for small/focused subtasks to save API tokens, and pad with 1 or more local subagents for large multi-step tasks (confirm if the user explicitly requested ${name} for heavy work).`);
    } else if (r.risk === 'healthy') {
      notes.push(`${name} subscription quota is HEALTHY (${r.minRemainingPercent !== null ? `${r.minRemainingPercent}%` : 'allowed'}) — prefer delegating here first when the subtask fits a CLI runtime (no nested forking, plan updates, or Iodine edit snapshots/Revert needed).`);
    } else {
      notes.push(`${name} subscription quota is UNKNOWN (${r.detail ?? 'no telemetry yet'}) — avoid relying solely on it for heavy tasks without padding with local subagents or confirming with the user if explicitly requested.`);
    }
  }
  return notes.join(' ');
}

