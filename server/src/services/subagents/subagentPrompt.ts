import {
  FALLBACK_SUBAGENT_MODEL,
  inferModelSpec,
  type ExistingSubagentSummary,
  type SubagentConfig,
  type SubagentForkContext,
  type SubagentRuntimeKind,
} from './types';

export function buildParentSubagentGuidance(
  config: SubagentConfig,
  depth: number,
  existingChildren: readonly ExistingSubagentSummary[] = [],
  totalSubagentsUsed = existingChildren.length,
): string {
  if (depth >= config.maxDepth) return '';

  const enabledSpecs = config.allowedModels
    .map(inferModelSpec)
    .filter((s): s is NonNullable<typeof s> => s !== null);

  const modelList = enabledSpecs.length > 0
    ? enabledSpecs.map(s => `  - \`${s.model}\` (${s.label}, provider: ${s.provider})`).join('\n')
    : `  - \`${FALLBACK_SUBAGENT_MODEL.model}\` (${FALLBACK_SUBAGENT_MODEL.label}, fallback default)`;

  const approvalClause = config.autoApproveAll
    ? 'All terminal commands are currently pre-approved, so subagent forking and resurrection are enabled.'
    : 'Subagent forking and resurrection are currently BLOCKED because terminal command auto-approval is OFF. If the user asks to fork/delegate to a subagent, you MUST refuse and ask them to enable "Auto-approve terminal commands in all chats" in Settings → Assistant (or click "Approve All (this chat)") first.';

  const existingSection = existingChildren.length > 0
    ? `\n- Existing direct child subagents you can **resurrect and reuse** via \`message_subagent\` (spawns a fresh subprocess with its full prior conversation context and does **NOT** consume a new subagent quota slot):\n${existingChildren.map(c =>
      `  - \`${c.id}\` — "${c.summary}" (model: ${c.model}, status: ${c.status}, turns: ${c.turns}${c.relevantFiles?.length ? `, files: ${c.relevantFiles.slice(0, 4).join(', ')}` : ''})`,
    ).join('\n')}\n  Prefer reusing an existing subagent with \`message_subagent\` whenever a task is a follow-up or overlaps with its prior context, instead of consuming quota with \`fork_subagent\`.`
    : '\n- You can also inspect your existing direct child subagents and remaining quota at any time with `list_subagents`, and resurrect/reuse any prior child with `message_subagent` (reusing prior context in a fresh subprocess without consuming a new subagent slot).';

  return `
## Subagents
You can delegate focused work to child subagents using \`fork_subagent\`, inspect existing direct children with \`list_subagents\`, resurrect or follow up with direct children via \`message_subagent\`, and wait for parallel children via \`wait_subagent\`.
- ${approvalClause}
- Limits: maximum recursion depth is ${config.maxDepth} (current depth: ${depth}); subagent quota used: ${totalSubagentsUsed}/${config.maxSubagents}.
- Pass a concise \`summary\` (3–8 words), clear \`task\`, optional \`relevant_files\` list, and any \`context\` needed.
- You may run multiple subagents in parallel by passing \`wait: false\`, then call \`wait_subagent\` to collect their answers before concluding your reply. Use \`wait: true\` (default) to wait inline for a single subagent.
- Only you can communicate with your direct child subagents; they report back only to you. If a child updates a plan task, it will include its signature in its reply so you can keep track of progress.${existingSection}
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
  runtime: SubagentRuntimeKind;
  workspacePath: string;
  forkContext: SubagentForkContext;
  allowedModels: string[];
  existingChildren?: readonly ExistingSubagentSummary[];
  totalSubagentsUsed?: number;
}): string {
  const {
    id,
    summary,
    depth,
    maxDepth,
    maxSubagents,
    runtime,
    workspacePath,
    forkContext,
    allowedModels,
    existingChildren = [],
    totalSubagentsUsed = existingChildren.length,
  } = params;
  const canForkMore = runtime === 'local' && depth < maxDepth;

  const filesSection = forkContext.relevantFiles?.length
    ? `\nRelevant files passed down by parent:\n${forkContext.relevantFiles.map(f => `- \`${f}\``).join('\n')}\nInspect these files first before broader searches.`
    : '';

  const contextSection = forkContext.context
    ? `\nParent pass-down context:\n${forkContext.context}`
    : '';

  const forkSection = canForkMore
    ? buildParentSubagentGuidance({
      maxDepth,
      maxSubagents,
      allowedModels,
      autoApproveAll: true,
    }, depth, existingChildren, totalSubagentsUsed)
    : `\n- You are at depth ${depth}/${maxDepth}: you CANNOT fork further subagents.`;

  const runtimeCapabilitiesNote = runtime === 'ssh'
    ? 'You are running in a remote SSH terminal runtime: you can read files and run remote terminal commands, and cannot edit or write files.'
    : runtime === 'docker'
      ? 'You are running inside a Docker container runtime.'
      : 'You are running as an isolated local child-process subagent in the workspace.';

  return `You are a child subagent forked by a parent coding agent.
Subagent ID: ${id}
Subagent Summary / Signature: "${summary}"
Nesting depth: ${depth} of ${maxDepth}
Workspace: ${workspacePath}
${runtimeCapabilitiesNote}
${filesSection}
${contextSection}

Strict operating rules:
- You communicate ONLY with your parent agent. Your final message will be returned directly to your parent.
- You CANNOT enter or modify planning mode and CANNOT open files in the user's editor (\`open_file\`, \`invoke_summary\`, \`switch_project\`, \`git_commit_compose\`, \`enter_planning_mode\`, \`exit_planning_mode\`, \`draft_plan\` are disabled).
- You CAN update existing plan task progress using \`set_plan_step\` and \`append_plan_note\` when appropriate. Whenever you update a task, clearly note your signature ("${summary}" / ${id}) and which step you updated in your response back to your parent so the parent can track progress.
- Prefer \`edit_file\` for modifying existing files and \`write_file\` for new files. Never use placeholder comments like "// rest of file unchanged".
- Be thorough in your work and concise in your final report back to your parent agent: summarize what you found, changed, verified, and any task updates you signed.${forkSection}`;
}

