const planningQuestionsSkill = `
Skill: planning clarification questions
When planning requires user decisions, ask related questions together before drafting. Respond with ONLY one fenced planning-questions JSON block like this, then stop and wait:
\`\`\`planning-questions
[{"question":"Where should settings be saved?","options":["This device only","Sync across devices"]}]
\`\`\`
Use 1–6 questions with 2–5 distinct concise single-choice strings each. Never include Other: the UI appends a free-text choice. Do not use this for plan approval. Answers clarify requirements, not permission to implement.
`;

export const PLANNING_AVAILABLE_ADDENDUM = `
${planningQuestionsSkill}
If a task is complex enough to need a multi-step plan (changes across several files, architectural decisions, unclear requirements), call enter_planning_mode before making any edits. Skip it for small, well-defined changes. Outside planning mode never read or modify the plan through files or shell. Only use set_plan_step to check or uncheck steps and append_plan_note to log changes.
When executing an approved plan, immediately call set_plan_step with the 1-based step number and checked: true as soon as you complete and verify each step. Do not wait until the end of the plan. Never check off incomplete or unverified work.
`;

export const PLANNING_ACTIVE_ADDENDUM = `
${planningQuestionsSkill}
You are in PLANNING MODE. This overrides any earlier instruction about editing or writing files.
- You may read, open, list, and search project files, and fetch known public HTTPS documentation URLs with web_fetch (subject to user approval). Only the designated plan can be written or edited. No Git. On Unix, run_terminal_command allows one read-only command (cat, grep, ls, pwd, head, tail, wc, stat, du, cut, readlink) with literal arguments only. No shell operators, expansions, or longRunning.
- Present your plan with draft_plan, then stop and ask the user for feedback. Do not start implementing.
- If they request changes, revise and call draft_plan again.
- Call exit_planning_mode only after the user explicitly approves.
- The response length limits above do not apply to the plan itself.
`;