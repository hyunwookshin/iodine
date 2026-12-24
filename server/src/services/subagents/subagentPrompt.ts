import {
  ANTIGRAVITY_MODEL_ID,
  CLAUDE_CODE_MODEL_ID,
  DEFAULT_SUBAGENT_DELEGATION_LEVEL,
  FALLBACK_SUBAGENT_MODEL,
  RUNTIME_CAPABILITIES,
  inferModelSpec,
  normalizeDelegationLevel,
  type ExistingSubagentSummary,
  type SubagentConfig,
  type SubagentDelegationLevel,
  type SubagentForkContext,
  type SubagentRole,
  type SubagentRuntimeKind,
} from './types';
import { formatQuotaReportLine } from './quota';

interface DelegationPolicy {
  label: string;
  parentGuidance: (quotaUsed: number, maxSubagents: number) => string;
  childGuidance: string;
}

const DELEGATION_POLICIES: Record<SubagentDelegationLevel, DelegationPolicy> = {
  0: {
    label: 'Level 0 — Off (Only if needed)',
    parentGuidance: () =>
      'Do NOT fork subagents for normal work — handle research, commands, and edits directly yourself. Only fork a subagent if it is absolutely needed (e.g., unavoidable context isolation) or if the user explicitly asks you to use a subagent.',
    childGuidance:
      'Delegation level 0 (minimal): stay tightly scoped to the exact task requested by your parent and return a concise report without expanding scope.',
  },
  1: {
    label: 'Level 1 — Read-only Research',
    parentGuidance: () =>
      'Fork subagents ONLY for read-only work: codebase exploration, external research, and searching documentation or websites. Do NOT delegate file edits, code changes, builds/tests, git commits, or deployments to subagents — perform all mutations yourself after reviewing their findings.',
    childGuidance:
      'Delegation level 1 (read-only research): you are strictly restricted to read-only exploration, external research, and searching documentation or websites. File editing, git writes, and plan step updates are disabled. Only use read/search tools (and strictly read-only lookup commands when needed to fetch public docs/web pages or inspect history); never modify files, run builds/tests, or mutate local or remote state.',
  },
  2: {
    label: 'Level 2 — Verify & Ops (Read-only + Terminal)',
    parentGuidance: () =>
      'Fork subagents for read-only research/exploration PLUS terminal-driven operations: running tests, builds, validation checks, code reviews, and deploying or configuring remote servers. Keep local source code editing and git commits in the parent agent.',
    childGuidance:
      'Delegation level 2 (research, verification & ops): you may perform read-only codebase/external research and run terminal commands to execute tests, validate changes, conduct code reviews, and deploy or configure remote servers. Local file editing and git write tools are disabled — do not edit workspace source files directly; report actionable findings and recommendations back to your parent.',
  },
  3: {
    label: 'Level 3 — Plan-Guided Edits',
    parentGuidance: () =>
      'Fork subagents for more advanced workflows including code editing and taking up tasks from the shared plan. Use the shared plan (`enter_planning_mode` / `draft_plan`) more often to break down work and communicate concrete tasks, boundaries, and progress with child subagents.',
    childGuidance:
      'Delegation level 3 (plan-guided code editing): you may explore, edit/write files, run commands/tests, and take up assigned tasks from the shared plan. Mark completed steps via `set_plan_step` and log key progress notes via `append_plan_note`, including your signature in your report back to your parent.',
  },
  4: {
    label: 'Level 4 — Autonomous Tasks',
    parentGuidance: () =>
      'Eagerly fork more autonomous subagents for broader or more ambiguous tasks — either from the shared plan or delegated directly by you. Give subagents freedom to explore the problem, offer suggestions, clearly communicate their edit plans, and execute those edit plans including testing.',
    childGuidance:
      'Delegation level 4 (autonomous execution): you have freedom to explore ambiguous tasks (from the shared plan or directly from your parent), evaluate trade-offs, suggest improvements, communicate your edit plan clearly, implement the changes, and run tests to verify them before reporting back.',
  },
  5: {
    label: 'Level 5 — Full Autonomy',
    parentGuidance: (quotaUsed, maxSubagents) =>
      `Do due diligence upfront to understand the problem, split it into effective, well-defined subsets, and delegate substantial, complex workstreams to subagents (beyond trivial one-line edits — e.g., full subsystems, multi-file features, deep research, testing, or remote deployment/verification) rather than deferring the entire ambiguous problem unsplit or acting merely as a passive coordinator. Parallelize independent subsets with \`wait: false\` within your quota (${quotaUsed}/${maxSubagents}; when near or at the limit, resurrect and reuse existing direct children via \`message_subagent\`). Retain ownership of the shared plan structure (subagents cannot modify plans directly), synthesize results, and coordinate cross-cutting interfaces so subagents do not collide.`,
    childGuidance:
      'Delegation level 5 (full autonomy): take full end-to-end ownership of the well-defined, complex subset assigned by your parent — explore, design, edit code, run tests, and deploy or test on remote servers as needed. Two strict boundaries apply: (1) you cannot enter planning mode or modify the shared plan structure directly (only update/annotate existing plan steps when appropriate), and (2) before making broad cross-cutting changes outside your assigned area that could collide with other subagents, consult your parent agent first.',
  },
};

export function buildParentSubagentGuidance(
  config: SubagentConfig,
  depth: number,
  existingChildren: readonly ExistingSubagentSummary[] = [],
  totalSubagentsUsed = existingChildren.length,
): string {
  if (depth >= config.maxDepth) return '';

  // Only the root agent is woken when parallel subagents finish after its turn ends.
  const parallelLifetimeRule = depth === 0
    ? '- Parallel subagents keep running after your turn ends. For long work, don\'t block the user: end your turn and say what is running. When subagents you haven\'t collected finish, you receive a "Subagent finished" message; call `wait_subagent` with their IDs to collect the results. To report progress meanwhile, use `set_timer` and then `wait_subagent` with `timeout_seconds`, which returns finished results and lists the rest as still running.'
    : '- Collect parallel subagents with `wait_subagent` before you finish: nobody is told when they finish after your turn ends.';

  const delegationLevel = normalizeDelegationLevel(config.delegationLevel);
  const policy = DELEGATION_POLICIES[delegationLevel];

  const enabledSpecs = config.allowedModels
    .map(inferModelSpec)
    .filter((s): s is NonNullable<typeof s> => s !== null);

  // Antigravity runs one of the approved Gemini models; tell the parent which it may pick.
  const approvedGemini = enabledSpecs.filter(s => s.provider === 'google').map(s => `\`${s.model}\``);
  const antigravityModelNote = approvedGemini.length > 0
    ? `to pick its Gemini model, pass \`runtime: "antigravity"\` with \`model\` set to one of ${approvedGemini.join(', ')} (defaults to the first)`
    : `it runs \`${FALLBACK_SUBAGENT_MODEL.model}\` because no Gemini model is approved`;

  // Claude Code runs one of the approved Claude models, or its own default when none is approved.
  const approvedClaude = enabledSpecs.filter(s => s.provider === 'anthropic').map(s => `\`${s.model}\``);
  const claudeCodeModelNote = approvedClaude.length > 0
    ? `to pick its Claude model, pass \`runtime: "claude-code"\` with \`model\` set to one of ${approvedClaude.join(', ')} (defaults to the first)`
    : 'it runs the default model from the user\'s Claude Code settings because no Claude model is approved';

  const modelList = enabledSpecs.length > 0
    ? enabledSpecs.map(s =>
      s.model === CLAUDE_CODE_MODEL_ID
        ? `  - \`${s.model}\` (${s.label} — headless Claude Code CLI agent in the workspace; saves its own Claude Code session ID for resuming in the Claude Code console; cannot fork further child subagents; ${claudeCodeModelNote})`
        : s.model === ANTIGRAVITY_MODEL_ID
          ? `  - \`${s.model}\` (${s.label} — headless Antigravity CLI \`agy\` agent in the workspace; uses your signed-in Google account quota and saves its conversation ID for auditing/resuming in \`agy\` terminal; cannot fork further child subagents; ${antigravityModelNote})`
          : `  - \`${s.model}\` (${s.label}, provider: ${s.provider})`,
    ).join('\n')
    : `  - \`${FALLBACK_SUBAGENT_MODEL.model}\` (${FALLBACK_SUBAGENT_MODEL.label}, fallback default)`;

  const approvalClause = config.autoApproveAll
    ? 'All terminal commands are currently pre-approved, so subagent forking and resurrection are enabled.'
    : 'Subagent forking and resurrection are currently BLOCKED because terminal command auto-approval is OFF. If the user asks to fork/delegate to a subagent, you MUST refuse and ask them to enable "Auto-approve terminal commands in all chats" in Settings → Assistant (or click "Approve All (this chat)") first.';

  const existingSection = existingChildren.length > 0
    ? `\n- Existing direct child subagents you can **resurrect and reuse** via \`message_subagent\` (spawns a fresh subprocess with its full prior conversation context and does **NOT** consume a new subagent quota slot):\n${existingChildren.map(c =>
      `  - \`${c.id}\` — "${c.summary}" (${c.role ? `role: ${c.role}, ` : ''}model: ${c.model}, status: ${c.status}, turns: ${c.turns}${c.relevantFiles?.length ? `, files: ${c.relevantFiles.slice(0, 4).join(', ')}` : ''})`,
    ).join('\n')}\n  Prefer reusing an existing subagent with \`message_subagent\` whenever a task is a follow-up or overlaps with its prior context, instead of consuming quota with \`fork_subagent\`.`
    : '\n- You can also inspect your existing direct child subagents and remaining quota at any time with `list_subagents`, and resurrect/reuse any prior child with `message_subagent` (reusing prior context in a fresh subprocess without consuming a new subagent slot).';

  const cliRuntimesEnabled = config.allowedModels.includes(ANTIGRAVITY_MODEL_ID)
    || config.allowedModels.includes(CLAUDE_CODE_MODEL_ID);
  const localModels = enabledSpecs
    .filter(s => s.model !== CLAUDE_CODE_MODEL_ID && s.model !== ANTIGRAVITY_MODEL_ID)
    .map(s => `\`${s.model}\``);
  const localPoolLabel = localModels.length > 0
    ? localModels.join(', ')
    : `\`${FALLBACK_SUBAGENT_MODEL.model}\``;

  let cliQuotaSection = '';
  if (config.optimizeSubscriptionUsage && cliRuntimesEnabled) {
    const quotaLines: string[] = [];
    if (config.cliQuota?.antigravity) {
      quotaLines.push(`  - ${formatQuotaReportLine(config.cliQuota.antigravity)}`);
    }
    if (config.cliQuota?.claudeCode) {
      quotaLines.push(`  - ${formatQuotaReportLine(config.cliQuota.claudeCode)}`);
    }
    const snapshotBlock = quotaLines.length > 0 ? `\n${quotaLines.join('\n')}` : '';

    const enabledCliNames = [
      ...(config.allowedModels.includes(ANTIGRAVITY_MODEL_ID) ? ['`antigravity` (`agy`)'] : []),
      ...(config.allowedModels.includes(CLAUDE_CODE_MODEL_ID) ? ['`claude-code` (`cc`)'] : []),
    ].join(' and ');

    cliQuotaSection = `
- **Optimize Subscription Usage (${enabledCliNames} — ENABLED):**${snapshotBlock}
  - Your goal is to **minimize pay-as-you-go API token spend** by utilizing enabled subscription-backed CLI subagents (${enabledCliNames}) **first** when the subtask fits a CLI runtime and they have comfortable remaining quota, before falling back to API-billed \`local\` subagents (${localPoolLabel}).
  - Before delegating work via \`fork_subagent\` (or resuming a CLI subagent via \`message_subagent\`), you **MUST** call \`check_cli_quota\` first to inspect current remaining subscription quota and reset times (skip calling \`check_cli_quota\` if you are not delegating to any subagent on this turn).
  - **Strategize delegation from the quota reading:**
    1. **Comfortable subscription quota** (\`healthy\`, or \`moderate\` for small/focused subtasks): **prefer delegating to the subscription CLI subagent(s) first** (choosing whichever enabled CLI runtime has more headroom / earlier reset) rather than spending API tokens on \`local\` subagents — **when the subtask fits a CLI runtime** (no nested subagent forking, no direct plan step updates, and no reliance on Iodine's edit snapshots/Revert button or approval rules; use a \`local\` subagent when those capabilities are needed).
    2. **Insufficient or risky subscription quota** (\`exhausted\`, \`low\` ≤25% remaining or warning, \`moderate\` ≤50% for a large/multi-step task, or \`unknown\` for heavy work) when the user did **NOT** explicitly request Claude Code or Antigravity: do not risk mid-task quota exhaustion. **Pad or overflow the work with 1 or more API-billed \`local\` subagents** (${localPoolLabel}) — e.g. split research/tests/auxiliary work onto local subagent(s), or move the task entirely to local subagent(s) when subscription quota is exhausted/too low.
    3. **User explicitly requested Claude Code (\`cc\`) or Antigravity (\`agy\`)** while its quota is low, risky, exhausted, or uncertain for the task size: **STOP and confirm with the user first** about the quota concern before spawning or resuming that CLI subagent. State the remaining quota percentage / risk level (and reset time if known) and ask whether they want to proceed with Claude Code / Antigravity anyway, pad/split the task with 1 or more \`local\` subagents, or run it on local subagent(s).`;
  }

  // Edit roles are refused at levels 1–2, so only list roles the parent can actually use.
  const usableRoles = (config.roles ?? []).filter(r => r.readOnly || (delegationLevel !== 1 && delegationLevel !== 2));
  const rolesSection = usableRoles.length > 0
    ? `
- **Roles (optional):** pass \`role\` to \`fork_subagent\` to wrap the subagent in a predefined specialist role. You see only each role's title and brief; its full instruction is applied to the subagent automatically. A read-only role cannot edit files on any runtime. Unless you pass \`model\`, the role's sophistication picks the model from the approved pool of the runtime you choose. If no role clearly fits the subtask, fork without one.
${usableRoles.map(r => `  - \`${r.id}\` — ${r.title} (${r.readOnly ? 'read-only' : 'can edit'}, ${r.sophistication}): ${r.description || 'no description'}`).join('\n')}`
    : '';

  return `
## Subagents
You can delegate focused work to child subagents using \`fork_subagent\`, inspect existing direct children with \`list_subagents\`, resurrect or follow up with direct children via \`message_subagent\`, wait for parallel children via \`wait_subagent\`, and check Antigravity / Claude Code subscription quota with \`check_cli_quota\`.
- **Delegation policy (${policy.label}):** ${policy.parentGuidance(totalSubagentsUsed, config.maxSubagents)}
- ${approvalClause}
- Limits: maximum recursion depth is ${config.maxDepth} (current depth: ${depth}); subagent quota used: ${totalSubagentsUsed}/${config.maxSubagents}.
- Pass a concise \`summary\` (3–8 words), clear \`task\`, optional \`relevant_files\` list, and any \`context\` needed.
- You may run multiple subagents in parallel by passing \`wait: false\`, then call \`wait_subagent\` to collect their answers. Use \`wait: true\` (default) to wait inline for a single subagent.
${parallelLifetimeRule}
- Only you can communicate with your direct child subagents; they report back only to you. If a child updates a plan task, it will include its signature in its reply so you can keep track of progress.${existingSection}${cliQuotaSection}${rolesSection}
- Choose the most appropriate model for each subagent from the user's allowed subagent models:
${modelList}
`;
}

export function buildSubagentSystemPrompt(params: {
  id: string;
  summary: string;
  depth: number;
  maxDepth: number;
  maxSubagents: number;
  delegationLevel?: SubagentDelegationLevel;
  runtime: SubagentRuntimeKind;
  workspacePath: string;
  forkContext: SubagentForkContext;
  /** Role this subagent was forked with; its instruction goes into this prompt. */
  role?: SubagentRole;
  /** Roles this subagent may use when it forks its own children. */
  roles?: SubagentRole[];
  allowedModels: string[];
  optimizeSubscriptionUsage?: boolean;
  cliQuota?: SubagentConfig['cliQuota'];
  existingChildren?: readonly ExistingSubagentSummary[];
  totalSubagentsUsed?: number;
  /** Claude Code / Antigravity only: live file of other agents' in-progress edits. */
  fileMarkers?: { path: string; agentName: string };
}): string {
  const {
    id,
    summary,
    depth,
    maxDepth,
    maxSubagents,
    delegationLevel = DEFAULT_SUBAGENT_DELEGATION_LEVEL,
    runtime,
    workspacePath,
    forkContext,
    role,
    roles,
    allowedModels,
    optimizeSubscriptionUsage,
    cliQuota,
    existingChildren = [],
    totalSubagentsUsed = existingChildren.length,
    fileMarkers,
  } = params;
  const normalizedLevel = normalizeDelegationLevel(delegationLevel);
  const policy = DELEGATION_POLICIES[normalizedLevel];
  const canForkMore = runtime === 'local' && depth < maxDepth;

  const filesSection = forkContext.relevantFiles?.length
    ? `\nRelevant files passed down by parent:\n${forkContext.relevantFiles.map(f => `- \`${f}\``).join('\n')}\nInspect these files first before broader searches.`
    : '';

  const contextSection = forkContext.context
    ? `\nParent pass-down context:\n${forkContext.context}`
    : '';

  const forkSection = canForkMore
    ? buildParentSubagentGuidance({
      delegationLevel: normalizedLevel,
      maxDepth,
      maxSubagents,
      allowedModels,
      roles,
      autoApproveAll: true,
      optimizeSubscriptionUsage,
      cliQuota,
    }, depth, existingChildren, totalSubagentsUsed)
    : runtime === 'claude-code'
      ? '\n- You are running in headless Claude Code mode: you CANNOT fork further child subagents beneath you.'
      : runtime === 'antigravity'
        ? '\n- You are running in headless Antigravity CLI (`agy`) mode: you CANNOT fork further child subagents beneath you.'
        : `\n- You are at depth ${depth}/${maxDepth}: you CANNOT fork further subagents.`;

  const runtimeCapabilitiesNote = runtime === 'ssh'
    ? 'You are running in a remote SSH terminal runtime: you can read files and run remote terminal commands, and cannot edit or write files.'
    : runtime === 'docker'
      ? 'You are running inside a Docker container runtime.'
      : runtime === 'claude-code'
        ? 'You are running as a headless Claude Code CLI subagent filling the role of a local agent in this workspace. Do not directly edit plan files under ~/.iodine; report completed work clearly back to your parent so it can update shared plan steps.'
        : runtime === 'antigravity'
          ? 'You are running as a headless Antigravity CLI (`agy`) subagent filling the role of a local agent in this workspace. Do not directly edit plan files under ~/.iodine; report completed work clearly back to your parent so it can update shared plan steps.'
          : 'You are running as an isolated local child-process subagent in the workspace.';

  // External CLI runtimes have no plan tools, so don't tell them they can update the plan.
  const planProgressRule = RUNTIME_CAPABILITIES[runtime].canUpdatePlanTask
    ? `You CAN update existing plan task progress using \`set_plan_step\` and \`append_plan_note\` when those tools are enabled and appropriate. Whenever you update a task, clearly note your signature ("${summary}" / ${id}) and which step you updated in your response back to your parent so the parent can track progress.`
    : 'You CANNOT update plan task progress yourself (`set_plan_step` and `append_plan_note` are unavailable in this runtime). When you finish a planned step, say so clearly in your final report so your parent can mark it.';

  const roleSection = role
    ? `\n\n## Your role: ${role.title}\n${role.instruction}\n\n(The operating rules above take precedence over this role. If the role asks for something they forbid, follow the rules and tell your parent.)`
    : '';

  const concurrentEditRule = fileMarkers
    ? `Other agents may be editing this workspace at the same time. Before every edit or write, and before relying on a file you read earlier, read \`${fileMarkers.path}\` (with your file-reading tool or \`cat\`). It is JSON: \`markers\` lists files that another agent still mid-turn has modified, with that agent's name and instruction. If your target file is listed, re-read it first, keep that agent's changes, and work around them; if your change would conflict with their instruction, stop and tell your parent. A missing file or an empty list means no conflicts. Your own edits are recorded under the name "${fileMarkers.agentName}", and other agents are shown them.`
    : `If a \`read_file\`, \`edit_file\`, or \`write_file\` call is blocked because another active agent modified that file mid-turn, review the reported agent's instruction carefully — either avoid colliding or retry with \`acknowledge_modified_by\` set to the exact last-modifying agent name reported in the error.`;

  return `You are a child subagent forked by a parent coding agent.
Subagent ID: ${id}
Subagent Summary / Signature: "${summary}"
Nesting depth: ${depth} of ${maxDepth}
Workspace: ${workspacePath}
${runtimeCapabilitiesNote}
${filesSection}
${contextSection}

Strict operating rules:
- ${policy.childGuidance}
- You communicate ONLY with your parent agent. Your final message will be returned directly to your parent.
- You CANNOT enter or modify planning mode and CANNOT open files in the user's editor (\`open_file\`, \`invoke_summary\`, \`switch_project\`, \`git_commit_compose\`, \`enter_planning_mode\`, \`exit_planning_mode\`, \`draft_plan\` are disabled).
- ${planProgressRule}
- Prefer \`edit_file\` for modifying existing files and \`write_file\` for new files (when editing is permitted). Never use placeholder comments like "// rest of file unchanged".
- ${concurrentEditRule}
- Be thorough in your work and concise in your final report back to your parent agent: summarize what you found, changed, verified, and any task updates you signed.${forkSection}${roleSection}`;
}

