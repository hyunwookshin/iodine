# Subagent Roles

A role is a specialist instruction the parent agent can wrap a subagent in, such as **Code Reviewer** or **Planning Subagent**. It works the same on every runtime (`local`, `claude-code`, `antigravity`). Forking without a role behaves exactly as before.

## What a role contains

| Field | Seen by | Purpose |
|-------|---------|---------|
| `id` | Parent | Slug the parent passes as `fork_subagent({ role })`. Fixed for built-in roles; for roles you add, derived from the title. |
| `title` | Parent, UI | Display name, also the badge on the subagent's conversation row. |
| `description` | Parent | The brief: what the role does, when to use it, and when not to. |
| `instruction` | Subagent only | Added to the subagent's system prompt under `## Your role: <title>`. |
| `sophistication` | Parent, server | `basic` / `standard` / `advanced`. Picks the model tier (see below). Named this way to avoid confusion with a model's own thinking setting. |
| `readOnly` | Parent, server | Enforced tool limits: no file edits or git writes. |

The parent never sees the instruction, which keeps its prompt small. With 6 roles the list costs a few hundred tokens.

## Settings

**Settings → Assistant → Subagent roles** (`assistant.subagentRoles`, setting type `roles`) lists the roles as collapsible cards with title, brief, instruction, sophistication and read-only (`SubagentRolesEditor.tsx`).

- **Built-in roles** can be edited but not deleted. They keep their ID when renamed, so they can always be found again, and show a `built-in · edited` pill once changed.
- **+ Add role** creates your own role. Its ID follows its title and never takes a built-in ID. Your own roles have a **Delete role** button.
- **Reset default roles** (`resetDefaultRoles`) puts the built-in roles back to their defaults, in their default order, and keeps the roles you added. It's disabled while the built-ins are unchanged. The setting's own **Reset** link restores the whole list, removing your roles too.

- Defaults: Code Reviewer, UX Reviewer, Architecture Reviewer, Refactoring Subagent, Planning Subagent, Test Writer (`client/src/settings/subagentRoles.ts`).
- Like other settings, only a changed list is persisted. Once you edit any role, the whole list is stored, so later changes to the built-in defaults won't reach you until you press **Reset**.
- `areSettingValuesEqual` compares objects by value, so an untouched list is never saved as an override.
- Limits: 20 roles; title 60, brief 400, instruction 8000 characters. The inputs enforce them, because an invalid stored list would fall back to the defaults on reload.
- A role with an empty title or instruction is shown as **incomplete** and is skipped by the server.

The client sends the list with every chat request as `subagentConfig.roles`. The server re-validates it with `sanitizeSubagentRoles` (`server/src/services/subagents/types.ts`), using `parseSubagentRole` from `conversationStore.ts`: well-formed roles only, first occurrence of each ID, at most 20.

## Avatars

`RoleAvatar` (`client/src/components/settings/RoleAvatar.tsx`) draws each role as a single-color person silhouette (`currentColor`), so it follows the theme. Built-in roles hold an item that hints at the role: a magnifying glass (Code Reviewer), an eye (UX Reviewer), a columned building (Architecture Reviewer), circular arrows (Refactoring), a clipboard checklist (Planning) and a flask (Test Writer). Any other role gets a plain silhouette; no icons are generated. The avatar appears on the role cards in Settings, in the role badge on subagent rows in the conversation list (`ConversationTreeList.tsx`), and as the node icon in the live Agent Tree (`AgentTree.tsx`), looked up by the role's ID. `SubagentManager.attributionWriterFor` also records `role.title` and `role.id` on Diff Mode line attribution.

## How the parent uses roles

`buildParentSubagentGuidance` adds a **Roles (optional)** section listing each role as:

```
- `code-reviewer` — Code Reviewer (read-only, advanced): <brief>
```

It tells the parent to fork without a role when none clearly fits. At delegation levels 1 and 2, roles that can edit are left out of the list, since the server would refuse them. Child subagents that can fork their own children get the same list.

`fork_subagent` takes an optional `role`. In `SubagentManager.forkSubagent`:

- An unknown role ID fails with the list of valid IDs.
- An edit role at delegation level 1 or 2 fails: those levels only allow read-only subagents.
- Otherwise a copy of the role is saved on the subagent's record (`ConversationRecord.role`), `role.id` is returned as `role` in the `fork_subagent` result, and `list_subagents` / the parent's existing-children list show `role.title`.

Resurrection via `message_subagent` uses the stored copy, so a subagent keeps the role it was forked with even if the setting is later edited or deleted.

## Read-only enforcement

`roleDelegationLevel(level, role)` caps a read-only role at **level 2** when the configured level is 0 or 3–5. Levels 1 and 2 are already read-only. The capped level then drives the existing per-runtime limits:

- **local**: `computeAllowedSubagentTools` removes `edit_file`, `write_file`, `git_commit`, `git_sync` and `set_plan_step`.
- **claude-code**: `computeClaudeCodeDisallowedTools` blocks `Edit`, `Write`, `NotebookEdit` and `git commit|push|add`.
- **antigravity**: the level-2 session settings deny `write_file(*)` and `command(git commit|push|add)`.

The subagent's prompt also switches to the level-2 guidance. As with level 2 generally, shell commands (`run_terminal_command` on `local`, `Bash` on `claude-code`, and `run_command` on `antigravity`) remain available — only direct file-edit tools and git-write commands are blocked — so read-only enforcement is strong against editing tools but not absolute against shell commands.

## Sophistication → model

`modelSophistication(modelId)` maps model families to tiers. Anything unmatched counts as `standard`.

| Tier | Anthropic | Google | OpenAI |
|------|-----------|--------|--------|
| `advanced` | Opus, Fable | Neon | Astra |
| `standard` | Sonnet | Helium | Sol |
| `basic` | Haiku | Hydrogen | Luna |

`pickModelForSophistication(pool, tier)` takes the exact tier if present, otherwise the nearest tier, preferring the more capable one on a tie. Within a tier, the first model in the approved list wins.

The pool depends on the runtime:

- **local**: approved non-CLI models (`resolveLocalModelForRole`). If none are approved, the normal resolution applies.
- **claude-code**: approved Anthropic models (`resolveClaudeCodeModel(…, sophistication)`). If none are approved, Claude Code's own default is used.
- **antigravity**: approved Gemini models (`resolveAntigravityGeminiModel(…, sophistication)`), falling back to Gemini 4 Hydrogen.

An explicit approved `model` from the parent always wins over the tier. The parent still chooses the runtime as before (its `runtime` argument, the Optimize Subscription Usage rules, or `model: "claude-code"` / `"antigravity"`).

## Not in this version

- Custom per-role tools (e.g. a timer tool). These would be local-only unless exposed to Claude Code through MCP.
- Skills loaded from a URL.
- Workspace role files (e.g. `.iodine/roles/*.md`).
- The server choosing the runtime from the role, and a role-selection test set.

## Tests

- `server/tests/subagentRoles.test.ts`: tier mapping and nearest-tier choice, sanitizing, level capping, parent guidance (titles and briefs only, edit roles hidden at levels 1–2), forking with a role (instruction, model, tools, stored copy), explicit model override, refusals, resurrection with the stored role, record parsing.
- `client/src/settings/settings.test.tsx`: default roles, list validation, ID generation, value comparison and persistence.
- `client/src/components/settings/SettingsPage.test.tsx`: the editor (expand, change sophistication, add, rename, toggle read-only, delete, reset).
- `client/src/components/right/ConversationTreeList.test.tsx`: the role badge.
