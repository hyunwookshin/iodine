import type { ChatMessage } from '../chatAttachments';
import { isScriptedModel } from '../scriptedModel';
import { parseSubagentRole } from '../conversationStore';
import type {
  SubagentForkContext,
  SubagentRole,
  SubagentRuntimeKind,
  SubagentSophistication,
  SubagentStatus,
  SubagentTaskUpdate,
} from '../conversationStore';
import type { ToolResult } from '../fileTools';
import { PROVIDER_MODEL_CATALOG } from '../modelCatalog.generated';
import type { CliQuotaSnapshot } from './quota';

export type { SubagentForkContext, SubagentRole, SubagentRuntimeKind, SubagentSophistication, SubagentStatus, SubagentTaskUpdate };

export interface SubagentCapabilities {
  canEditFiles: boolean;
  canWriteFiles: boolean;
  canReadFiles: boolean;
  canRunCommands: boolean;
  canFork: boolean;
  canUpdatePlanTask: boolean;
}

export const RUNTIME_CAPABILITIES: Record<SubagentRuntimeKind, SubagentCapabilities> = {
  local: {
    canEditFiles: true,
    canWriteFiles: true,
    canReadFiles: true,
    canRunCommands: true,
    canFork: true,
    canUpdatePlanTask: true,
  },
  // Headless Claude Code CLI agent: acts like a local agent, persists its own session ID, cannot fork child subagents.
  'claude-code': {
    canEditFiles: true,
    canWriteFiles: true,
    canReadFiles: true,
    canRunCommands: true,
    canFork: false,
    canUpdatePlanTask: false,
  },
  // Headless Antigravity CLI (`agy`) agent: uses signed-in Google account quota, persists conversation ID, cannot fork children.
  antigravity: {
    canEditFiles: true,
    canWriteFiles: true,
    canReadFiles: true,
    canRunCommands: true,
    canFork: false,
    canUpdatePlanTask: false,
  },
  // Future remote SSH terminal runtime: read files and run remote terminal commands only (no file edits/writes).
  ssh: {
    canEditFiles: false,
    canWriteFiles: false,
    canReadFiles: true,
    canRunCommands: true,
    canFork: false,
    canUpdatePlanTask: false,
  },
  // Future Docker container runtime: isolated container workspace.
  docker: {
    canEditFiles: true,
    canWriteFiles: true,
    canReadFiles: true,
    canRunCommands: true,
    canFork: false,
    canUpdatePlanTask: false,
  },
};

export interface SubagentModelSpec {
  /** `scripted` is the end-to-end test model, only recognized with IODINE_TEST_MODE=1. */
  provider: 'anthropic' | 'openai' | 'google' | 'claude-code' | 'antigravity' | 'scripted';
  model: string;
  label: string;
}

export const CLAUDE_CODE_MODEL_ID = 'claude-code';

export const CLAUDE_CODE_MODEL_SPEC: SubagentModelSpec = {
  provider: 'claude-code',
  model: CLAUDE_CODE_MODEL_ID,
  label: 'Claude Code',
};

export const ANTIGRAVITY_MODEL_ID = 'antigravity';

export const ANTIGRAVITY_MODEL_SPEC: SubagentModelSpec = {
  provider: 'antigravity',
  model: ANTIGRAVITY_MODEL_ID,
  label: 'Antigravity CLI',
};

export const FALLBACK_SUBAGENT_MODEL: SubagentModelSpec = {
  provider: 'google',
  model: 'gemini-4-hydrogen',
  label: 'Gemini 4 Hydrogen',
};

/** Every chat model in client/src/providers.ts (via the generated catalog), plus the headless CLI agents. */
export const SUBAGENT_MODEL_CATALOG: readonly SubagentModelSpec[] = [
  ...PROVIDER_MODEL_CATALOG
    .filter((m): m is typeof m & { provider: 'anthropic' | 'openai' | 'google' } =>
      m.provider === 'anthropic' || m.provider === 'openai' || m.provider === 'google')
    .map(m => ({ provider: m.provider, model: m.model, label: m.label })),
  CLAUDE_CODE_MODEL_SPEC,
  ANTIGRAVITY_MODEL_SPEC,
]

const MODEL_BY_ID = new Map<string, SubagentModelSpec>(
  SUBAGENT_MODEL_CATALOG.map(spec => [spec.model, spec]),
);

export function inferModelSpec(modelId: string): SubagentModelSpec | null {
  const known = MODEL_BY_ID.get(modelId);
  if (known) return known;
  if (modelId === CLAUDE_CODE_MODEL_ID) return CLAUDE_CODE_MODEL_SPEC;
  if (modelId === ANTIGRAVITY_MODEL_ID) return ANTIGRAVITY_MODEL_SPEC;
  if (isScriptedModel(modelId)) return { provider: 'scripted', model: modelId, label: 'Scripted test model' };
  if (modelId.startsWith('claude-')) return { provider: 'anthropic', model: modelId, label: modelId };
  if (modelId.startsWith('gemini-')) return { provider: 'google', model: modelId, label: modelId };
  if (modelId.startsWith('gpt-') || /^o[134]/.test(modelId)) return { provider: 'openai', model: modelId, label: modelId };
  return null;
}

/**
 * Resolves the model/provider for a forked subagent:
 * - If the user enabled no models in Settings, always falls back to Gemini 4 Hydrogen.
 * - If the parent requested a model that is in the allowed list, uses it.
 * - Otherwise picks the first valid model in the allowed list (or fallback).
 */
/**
 * Picks the Gemini model an Antigravity CLI subagent runs, strictly from the approved
 * Gemini models in `allowedModelIds`: the requested one if approved, else the first
 * approved Gemini model, else the Settings fallback (Gemini 4 Hydrogen).
 * Returns Iodine's own model ID; the runtime maps it to agy's ID.
 */
export function resolveAntigravityGeminiModel(
  requestedModel: string | undefined,
  allowedModelIds: readonly string[],
  sophistication?: SubagentSophistication,
): SubagentModelSpec {
  const approvedGemini = allowedModelIds
    .map(inferModelSpec)
    .filter((s): s is SubagentModelSpec => s !== null && s.provider === 'google');
  const requested = requestedModel?.trim();
  return approvedGemini.find(s => s.model === requested)
    ?? (sophistication ? pickModelForSophistication(approvedGemini, sophistication) : approvedGemini[0])
    ?? FALLBACK_SUBAGENT_MODEL;
}

const SOPHISTICATION_RANK: Record<SubagentSophistication, number> = { basic: 0, standard: 1, advanced: 2 };

/** Model-family patterns → sophistication tier. Models matching none count as `standard`. */
const SOPHISTICATION_RULES: ReadonlyArray<readonly [RegExp, SubagentSophistication]> = [
  [/^claude-(opus|fable)-/, 'advanced'],
  [/^claude-sonnet-/, 'standard'],
  [/^claude-haiku-/, 'basic'],
  [/^gemini-.*neon/, 'advanced'],
  [/^gemini-.*helium/, 'standard'],
  [/^gemini-.*hydrogen/, 'basic'],
  [/^gpt-.*astra/, 'advanced'],
  [/^gpt-.*sol/, 'standard'],
  [/^gpt-.*luna/, 'basic'],
];

export function modelSophistication(modelId: string): SubagentSophistication {
  return SOPHISTICATION_RULES.find(([re]) => re.test(modelId))?.[1] ?? 'standard';
}

/**
 * Model to use when a request names a provider but no model: that provider's lowest-ranked
 * model in client/src/providers.ts (first in picker order on a tie). Unknown providers fall
 * back to the first provider's list. Throws only if the catalog is empty.
 */
export function lowestRankedModel(provider: string): string {
  const own = PROVIDER_MODEL_CATALOG.filter(m => m.provider === provider);
  const pool = own.length > 0 ? own : PROVIDER_MODEL_CATALOG.filter(m => m.provider === PROVIDER_MODEL_CATALOG[0]?.provider);
  let best = pool[0];
  if (!best) throw new Error('The model catalog is empty; run `npm run sync-models --workspace=server`.');
  for (const m of pool) {
    if (SOPHISTICATION_RANK[modelSophistication(m.model)] < SOPHISTICATION_RANK[modelSophistication(best.model)]) best = m;
  }
  return best.model;
}

/**
 * Picks the model in `pool` closest to the wanted tier: an exact tier first, then the nearest
 * tier, preferring the more capable one on a tie. Within a tier, the first in pool order wins
 * (pool order follows the user's approved list). Returns null for an empty pool.
 */
export function pickModelForSophistication(
  pool: readonly SubagentModelSpec[],
  wanted: SubagentSophistication,
): SubagentModelSpec | null {
  let best: SubagentModelSpec | null = null;
  let bestScore = Infinity;
  for (const spec of pool) {
    const rank = SOPHISTICATION_RANK[modelSophistication(spec.model)];
    const distance = Math.abs(rank - SOPHISTICATION_RANK[wanted]);
    // Distance dominates; on equal distance the higher tier scores lower (better).
    const score = distance * 10 - rank;
    if (score < bestScore) {
      best = spec;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Picks the model for a local subagent wrapped in a role: the requested model if it is an
 * approved non-CLI model, else the approved non-CLI model nearest the role's sophistication.
 * Returns null when no non-CLI model is approved.
 */
export function resolveLocalModelForRole(
  requestedModel: string | undefined,
  allowedModelIds: readonly string[],
  sophistication: SubagentSophistication,
): SubagentModelSpec | null {
  const pool = allowedModelIds
    .map(inferModelSpec)
    .filter((s): s is SubagentModelSpec => s !== null && s.provider !== 'claude-code' && s.provider !== 'antigravity');
  const requested = requestedModel?.trim();
  return pool.find(s => s.model === requested) ?? pickModelForSophistication(pool, sophistication);
}

/**
 * Picks the model a Claude Code subagent runs, strictly from the approved Anthropic models
 * in `allowedModelIds`: the requested one if approved, else the first approved one.
 * Returns null when no Anthropic model is approved, so Claude Code keeps its own default.
 * The ID is passed to `claude --model` unchanged (it accepts full model names).
 */
export function resolveClaudeCodeModel(
  requestedModel: string | undefined,
  allowedModelIds: readonly string[],
  sophistication?: SubagentSophistication,
): SubagentModelSpec | null {
  const approvedClaude = allowedModelIds
    .map(inferModelSpec)
    .filter((s): s is SubagentModelSpec => s !== null && s.provider === 'anthropic');
  const requested = requestedModel?.trim();
  return approvedClaude.find(s => s.model === requested)
    ?? (sophistication ? pickModelForSophistication(approvedClaude, sophistication) : approvedClaude[0])
    ?? null;
}

export function resolveSubagentModel(
  requestedModel: string | undefined,
  allowedModelIds: readonly string[],
): SubagentModelSpec {
  const validAllowed = allowedModelIds
    .map(inferModelSpec)
    .filter((s): s is SubagentModelSpec => s !== null);

  if (validAllowed.length === 0) {
    return FALLBACK_SUBAGENT_MODEL;
  }

  if (requestedModel) {
    const trimmed = requestedModel.trim();
    const exact = validAllowed.find(s => s.model === trimmed);
    if (exact) return exact;
  }

  return validAllowed[0];
}

export type SubagentDelegationLevel = 0 | 1 | 2 | 3 | 4 | 5;

export const MIN_SUBAGENT_DELEGATION_LEVEL: SubagentDelegationLevel = 0;
export const MAX_SUBAGENT_DELEGATION_LEVEL: SubagentDelegationLevel = 5;
export const DEFAULT_SUBAGENT_DELEGATION_LEVEL: SubagentDelegationLevel = 3;

export function normalizeDelegationLevel(value: unknown): SubagentDelegationLevel {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SUBAGENT_DELEGATION_LEVEL;
  }
  const clamped = Math.min(MAX_SUBAGENT_DELEGATION_LEVEL, Math.max(MIN_SUBAGENT_DELEGATION_LEVEL, Math.floor(value)));
  return clamped as SubagentDelegationLevel;
}

export interface SubagentConfig {
  /** Discrete 0–5 delegation eagerness and autonomy level (default 3). */
  delegationLevel?: SubagentDelegationLevel;
  /** Maximum recursion depth: 1 = child only, 2 = child + grandchild (default 2). */
  maxDepth: number;
  /** Maximum total subagents per root conversation tree (default 10). */
  maxSubagents: number;
  /** Model IDs checked in Settings; empty falls back to gemini-4-hydrogen. */
  allowedModels: string[];
  /** True only when all terminal commands are pre-approved (required to fork subagents). */
  autoApproveAll: boolean;
  /** When true, prefer subscription CLI quota (agy / Claude Code) first to minimize API token spend, checking quota and padding/confirming when risky. */
  optimizeSubscriptionUsage?: boolean;
  /** Roles the parent may wrap subagents in (from Settings). Empty or missing means no roles. */
  roles?: SubagentRole[];
  /** Optional pre-fetched CLI quota snapshot. */
  cliQuota?: CliQuotaSnapshot;
}

export const DEFAULT_SUBAGENT_CONFIG: SubagentConfig = {
  delegationLevel: DEFAULT_SUBAGENT_DELEGATION_LEVEL,
  maxDepth: 2,
  maxSubagents: 10,
  allowedModels: [
    'claude-fable-5-2',
    'gpt-6-luna',
    'gpt-6.2-sol',
    'gemini-4-hydrogen',
    'gemini-4-helium',
  ],
  autoApproveAll: false,
  optimizeSubscriptionUsage: false,
};

/** Tools that are ALWAYS forbidden for subagents (distracting UI actions & planning mode control). */
export const SUBAGENT_BLOCKED_TOOLS = new Set<string>([
  'open_file',
  'invoke_summary',
  'switch_project',
  'git_commit_compose',
  'enter_planning_mode',
  'exit_planning_mode',
  'draft_plan',
  'web_fetch',
  // Only the root agent can end its turn and be woken up later.
  'set_timer',
]);

export const SUBAGENT_ORCHESTRATION_TOOLS = new Set<string>([
  'fork_subagent',
  'wait_subagent',
  'message_subagent',
  'list_subagents',
  'check_cli_quota',
]);

/**
 * Tools that start subagent work, hidden from the root agent in Mentor mode. Waiting on and listing
 * subagents stay available so ones started before Mentor mode was turned on can still be collected.
 */
export const MENTOR_MODE_BLOCKED_TOOLS = new Set<string>([
  'fork_subagent',
  'message_subagent',
  'check_cli_quota',
]);

export interface ExistingSubagentSummary {
  id: string;
  summary: string;
  model: string;
  provider: string;
  runtime: SubagentRuntimeKind;
  status: SubagentStatus;
  depth: number;
  turns: number;
  isLiveProcess: boolean;
  relevantFiles?: string[];
  taskUpdatesCount: number;
  /** Title of the role the subagent was forked with, if any. */
  role?: string;
  claudeSessionId?: string;
  antigravityConversationId?: string;
}

export const SUBAGENT_PLAN_PROGRESS_TOOLS = new Set<string>([
  'set_plan_step',
  'append_plan_note',
]);

/**
 * Delegation level a subagent actually runs at. A read-only role caps levels 0 and 3–5 at
 * level 2 (research, commands and reviews, but no file edits or git writes), which every
 * runtime already enforces; levels 1 and 2 are already read-only.
 */
export function roleDelegationLevel(
  level: SubagentDelegationLevel,
  role: Pick<SubagentRole, 'readOnly'> | undefined,
): SubagentDelegationLevel {
  return role?.readOnly && (level === 0 || level >= 3) ? 2 : level;
}

export const MAX_SUBAGENT_ROLES = 20;

/** Keeps well-formed roles from an untrusted list: first occurrence of each ID, at most 20. */
export function sanitizeSubagentRoles(value: unknown): SubagentRole[] {
  if (!Array.isArray(value)) return [];
  const out: SubagentRole[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const role = parseSubagentRole(item);
    if (!role || seen.has(role.id)) continue;
    seen.add(role.id);
    out.push(role);
    if (out.length >= MAX_SUBAGENT_ROLES) break;
  }
  return out;
}

export function computeAllowedSubagentTools(
  allToolNames: readonly string[],
  capabilities: SubagentCapabilities,
  depth: number,
  maxDepth: number,
  delegationLevel: SubagentDelegationLevel = DEFAULT_SUBAGENT_DELEGATION_LEVEL,
): string[] {
  const level = normalizeDelegationLevel(delegationLevel);
  return allToolNames.filter(name => {
    if (SUBAGENT_BLOCKED_TOOLS.has(name)) return false;
    if (!capabilities.canEditFiles && name === 'edit_file') return false;
    if (!capabilities.canWriteFiles && name === 'write_file') return false;
    if (!capabilities.canReadFiles && (name === 'read_file' || name === 'list_directory' || name === 'search_files')) return false;
    if (!capabilities.canRunCommands && (name === 'run_terminal_command' || name === 'git_commit' || name === 'git_sync')) return false;
    if (!capabilities.canUpdatePlanTask && SUBAGENT_PLAN_PROGRESS_TOOLS.has(name)) return false;
    if ((!capabilities.canFork || depth >= maxDepth) && SUBAGENT_ORCHESTRATION_TOOLS.has(name)) return false;
    // Level 1 (read-only research) and Level 2 (research + terminal ops) disallow workspace edits, git writes, and plan step completion.
    if (level === 1 && (name === 'edit_file' || name === 'write_file' || name === 'git_commit' || name === 'git_sync' || SUBAGENT_PLAN_PROGRESS_TOOLS.has(name))) {
      return false;
    }
    if (level === 2 && (name === 'edit_file' || name === 'write_file' || name === 'git_commit' || name === 'git_sync' || name === 'set_plan_step')) {
      return false;
    }
    return true;
  });
}

export interface SubagentRuntimeEvent {
  type: 'state_snapshot' | 'text_delta' | 'thought_delta' | 'tool_call' | 'tool_result' | 'command_output';
  data: Record<string, unknown>;
}

export interface SubagentTurnResult {
  text: string;
  error?: string;
  history: ChatMessage[];
  uiMessages: unknown[];
  claudeSessionId?: string;
  antigravityConversationId?: string;
}

export type SubagentRpcHandler = (toolName: string, input: Record<string, unknown>, toolCallId?: string) => Promise<ToolResult>;

export interface SubagentSpawnParams {
  id: string;
  parentId: string;
  rootId: string;
  depth: number;
  summary: string;
  workspacePath: string;
  provider: SubagentModelSpec['provider'];
  model: string;
  systemPrompt: string;
  allowedTools: string[];
  delegationLevel?: SubagentDelegationLevel;
  redactSecrets: boolean;
  initialHistory?: ChatMessage[];
  initialUiMessages?: unknown[];
  claudeSessionId?: string;
  antigravityConversationId?: string;
  onRpc: SubagentRpcHandler;
}

export interface SubagentHandle {
  readonly id: string;
  readonly kind: SubagentRuntimeKind;
  sendTurn(message: string): Promise<SubagentTurnResult>;
  abort(): void;
  dispose(): void;
  onEvent(listener: (event: SubagentRuntimeEvent) => void): () => void;
}

export interface SubagentRuntime {
  readonly kind: SubagentRuntimeKind;
  readonly capabilities: SubagentCapabilities;
  spawn(params: SubagentSpawnParams): Promise<SubagentHandle>;
}

