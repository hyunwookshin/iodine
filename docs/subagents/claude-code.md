# Claude Code Subagent Runtime (`claude-code`)

The `claude-code` runtime lets a parent Iodine agent fork a child subagent that runs as a **headless Claude Code CLI process** (`claude -p`) in the open workspace, instead of as an Iodine-hosted LLM loop. The child uses the user's logged-in Claude Code account rather than Iodine's Anthropic API key. Its Claude Code **session ID** is saved on the Iodine conversation record, so the session can be resumed for follow-up turns, reopened by the user in a terminal, and synced back into Iodine afterwards.

Display label: **Claude Code**. Internal identifiers: runtime kind `'claude-code'`, settings/fallback model ID `CLAUDE_CODE_MODEL_ID = 'claude-code'`, provider `'claude-code'` (stored records set `model` to the chosen approved Claude model ID, keeping `'claude-code'` only when no Claude model is approved or on legacy records). See [README.md](./README.md) for cross-runtime orchestration, background wake-up, and quota optimization policy.

## File Map

| File | Role |
|------|------|
| `server/src/services/subagents/claudeCode/runtime.ts` | `ClaudeCodeSubagentRuntime` (spawns `claude`, parses `stream-json`, emits events), `buildClaudeCodeArgs`, `computeClaudeCodeDisallowedTools`, `killAllClaudeCodeSubagents`. |
| `server/src/services/subagents/claudeCode/transcript.ts` | Finds and parses `~/.claude/projects/<encoded-workspace>/<sessionId>.jsonl`. Contains `syncClaudeCodeSessionRecord`, `parseClaudeSessionJsonl`, `findClaudeSessionJsonl`, `encodeClaudeProjectDir`, `extractToolResultPreview`. |
| `server/src/services/subagents/claudeCode/binary.ts` | `resolveClaudeExecutable`, `isClaudeExecutableOnPath`, `buildSanitizedClaudeEnv`, and `probeClaudeCodeStatus` (version plus `claude auth status --json`). |
| `server/src/services/subagents/claudeCode/index.ts` | Barrel re-export of the three modules. |
| `server/src/routes/claudeCode.ts`, `server/src/routes/subagentQuota.ts` | `GET /api/claude-code/status`, `POST /api/claude-code/test-run`, `GET /api/subagents/quota`, and `POST /api/subagents/quota/refresh`, mounted in `server/src/app.ts`. |
| `server/src/services/subagents/quota.ts` | `checkClaudeCodeQuota`, `parseClaudeRateLimitEvent`, `recordClaudeCodeRateLimit`, `recordClaudeCodeRateLimitError`, and explicit `probeClaudeCodeQuotaLive`. |
| `server/src/services/subagents/fileConflictGuard.ts`, `server/src/services/attribution/observe.ts` | Advisory marker files (`~/.iodine/<workspace-md5>/file-markers/<id>.json`) and live `EXTERNAL_CLI_WRITE_TOOL_NAMES` tracking for conflict markers and Diff Mode line attribution. |
| `server/src/services/subagents/types.ts` | `CLAUDE_CODE_MODEL_ID`, `CLAUDE_CODE_MODEL_SPEC`, `RUNTIME_CAPABILITIES['claude-code']`, `SubagentSpawnParams.claudeSessionId`, `SubagentTurnResult.claudeSessionId`, `normalizeDelegationLevel`. |
| `server/src/services/subagents/runtimeRegistry.ts` | `SubagentRuntimeRegistry` registers `new ClaudeCodeSubagentRuntime()` next to the local and Antigravity runtimes. |
| `server/src/services/subagents/subagentManager.ts` | Chooses the runtime in `forkSubagent`, checks it is enabled in settings, syncs the transcript before spawning (`ensureHandle`) and during hydration, and saves `claudeSessionId` from snapshots and turn results. |
| `server/src/services/subagents/subagentPrompt.ts` | Runtime-specific lines in the parent model list and the child system prompt. |
| `server/src/services/conversationStore.ts` | `ConversationRecord.claudeSessionId` / `claudeSyncedAt`, validated by `isValidId`. |
| `server/src/routes/conversations.ts` | `GET /api/conversations` and `GET /api/conversations/:id` run `syncClaudeCodeSessionRecord` on read. |
| `server/src/services/fileTools.ts` | `fork_subagent` schema documents `runtime: "claude-code"`. |
| `client/src/settings/schema.ts` | The **Claude Code** option in `assistant.subagentModels`. |
| `client/src/components/settings/SettingRow.tsx` | Orange group accent and badge for `badgeVariant: 'claude-code'` options. |
| `client/src/components/right/ConversationTreeList.tsx`, `client/src/components/right/AgentTree.tsx` | `isClaudeCodeConversation`, `externalSessionIdOf`, orange rows, error/aborted badges, **GET ID** control, and live Agent Tree coloring/activity verbs. |
| `client/src/components/right/ClaudeSessionIdDialog.tsx` | Resume dialog plus `buildClaudeResumeCommand`. Shared with Antigravity through the `provider` prop. |
| `client/src/components/right/CodingAssistant.tsx` | Badge on `fork_subagent` tool blocks, **↻ Sync** / ID buttons in the subagent inspector, auto-sync on window focus. |
| `client/src/index.css` | `--color-claude-code`, `--color-claude-code-bg`, `--color-claude-code-border` (dark and light). |
| `client/src/api/claudeCode.ts`, `client/src/api/subagentQuota.ts` | `fetchClaudeCodeStatus`, `runClaudeCodeTestRun`, `fetchSubagentQuota`, `refreshSubagentQuota`. |
| `client/src/components/settings/ClaudeCodeSetupDialog.tsx`, `client/src/components/settings/CliQuotaStatusPanel.tsx` | **Setup & Verify…** wizard and quota status / **Probe Claude Code Quota** controls in Settings. |
| `client/src/utils/claudeCli.ts` | `claudeWithoutApiKey`, the `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN` prefix for every `claude` command the UI runs or copies. |

## Enabling the Runtime

1. **Settings → Assistant → Allowed subagent models**: check **Claude Code**. This adds `'claude-code'` to `assistant.subagentModels`. It is not in `DEFAULT_SUBAGENT_MODELS`, so it is off by default.
2. Subagent forking needs **Auto-approve terminal commands in all chats** (or **Approve All (this chat)**) because `SubagentManager.forkSubagent` and resurrection through `messageSubagent` both require `config.autoApproveAll`.
3. The `claude` binary must be installed and logged in. `resolveClaudeExecutable` checks, in order: an explicit `executable` override (tests), `IODINE_CLAUDE_BIN`, `PATH`, then `~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin`, `/usr/local/bin`, and `~/bin`. The binary is resolved on every turn, so installing it doesn't need a server restart.
4. **Setup & Verify…** next to the Claude Code option opens `ClaudeCodeSetupDialog`:
   - **Install:** shows the detected path and version from `GET /api/claude-code/status`, or the official installer when missing. Notes when `claude` is found off `PATH`.
   - **Sign in:** `claude auth login`, a switch-account command, `claude auth status --text`, and `claude doctor`. The status probe runs with the API key stripped, so it reports the login subagents will actually use (e.g. "Signed in via claude.ai (…, pro)").
   - **Verify:** **Run Test Prompt** calls `POST /api/claude-code/test-run`, which runs one `Reply with exactly: CLAUDE_OK` turn at delegation level 1 in the workspace (it does create a short Claude Code session there) and enables Claude Code in Settings on success.

   With `ANTHROPIC_API_KEY` set, Claude Code uses the key instead of the login (`auth status` reports `authMethod: "api_key"` and the claude.ai login as "not in use"). Iodine's terminal inherits the server's environment, which often carries that key. So every `claude` command the setup dialog and the resume dialog run or copy is prefixed by `claudeWithoutApiKey` (`env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude …`). On Windows the prefix is omitted because the shell has no `env -u`.

## Runtime Selection

In `SubagentManager.forkSubagent`:

- `fork_subagent({ runtime: 'claude-code', … })`: if `'claude-code'` is missing from `allowedModels`, the call returns an error ("Claude Code subagent runtime is not enabled. Enable "Claude Code" in Settings → Assistant → Allowed subagent models first."). Otherwise `runtimeKind = 'claude-code'`, and the model is chosen as in **Model Selection** below.
- `fork_subagent({ model: 'claude-code' })` without `runtime`: `resolveSubagentModel` returns the Claude Code spec, and the runtime is derived from it (`modelSpec.model === CLAUDE_CODE_MODEL_ID ? 'claude-code' : …`).
- If `'claude-code'` is the first allowed model and the parent requests nothing, or requests a model that is not allowed, the fallback picks Claude Code too.
- `message_subagent({ model })` cannot switch the model or runtime of a `claude-code` subagent. Model overrides only apply to non-CLI runtimes.

### Model Selection

A Claude Code subagent runs a Claude model chosen **only from the Claude models approved** in **Settings → Assistant → Allowed subagent models**, the same way Antigravity picks from the approved Gemini models:

- `SubagentManager.forkSubagent` calls `resolveClaudeCodeModel(requestedModel, allowedModels, role?.sophistication)` (`types.ts`): the requested model if it is an approved Anthropic model, otherwise the approved Anthropic model matching the role's sophistication (via `pickModelForSophistication`, or the first approved one when no role is used). A requested non-Claude model is never used.
- If no Claude model is approved, it returns `null` and the subagent keeps `CLAUDE_CODE_MODEL_SPEC`: no `--model` is sent, so Claude Code uses the default from the user's own settings (`~/.claude/settings.json` `model`, or a workspace `.claude/settings.json`).
- The record stores Iodine's ID (`model: 'claude-opus-5-5'`, with `runtime` and `provider` still `'claude-code'`), the tool preview label becomes `Claude Code · Claude Opus 5.5`, and conversation tree rows show `· claude-opus-5-5`.
- The ID is passed to `--model` unchanged on every turn, including resumes. Claude Code accepts full model names, and the exact ID is used rather than an alias because aliases can lag (`sonnet` resolved to Claude Sonnet 5.5 while `claude-sonnet-5-6` ran 5.6). Only IDs matching `^claude-[a-z0-9.-]+$` are passed.
- Claude Code validates the model itself. A model it doesn't know prints `[claude-code:unrecognized_model]` on stderr and still tries the API. A model the account can't use returns an `is_error` result (for example, Fable on a Pro plan: "Fable requires usage credits"), and the turn fails with that message.
- The parent's guidance lists the approved Claude IDs it may pass as `model` with `runtime: "claude-code"`.
- Records created before model selection keep `model: 'claude-code'`, and their turns get no `--model`.

The parent's system prompt (`buildParentSubagentGuidance`) lists the option as:
`` `claude-code` (Claude Code — headless Claude Code CLI agent in the workspace; saves its own Claude Code session ID for resuming in the Claude Code console; cannot fork further child subagents; <model note>) ``, where the model note names the approved Claude IDs or says Claude Code's default is used.

## Process Invocation

`ClaudeCodeSubagentRuntime.spawn()` returns a `SubagentHandle`. Each `sendTurn(message)` starts **one short-lived `claude` process per turn**:

```
claude -p --output-format stream-json --verbose --dangerously-skip-permissions \
       --disallowedTools <list> \
       [ --model <claude-id> ]                                    # every turn, when a Claude model was chosen
       [ --resume <sessionId> ]                                   # follow-up turns
       [ -n <summary≤120 chars> --append-system-prompt <prompt> ]  # first turn only
```

- **Prompt via stdin.** The turn message is written to `child.stdin`, then stdin is closed. An `error` listener on stdin swallows EPIPE when `claude` exits before reading a large prompt. The `close` / `error` handlers report the actual failure.
- **cwd** is `params.workspacePath`, falling back to `process.cwd()`.
- **First turn vs resume** (`buildClaudeCodeArgs`): when a valid `sessionId` exists, only `--resume <id>` is added. The session name (`-n`, which is the subagent summary trimmed to 120 characters) and `--append-system-prompt` (the Iodine subagent system prompt from `buildSubagentSystemPrompt`) are sent only when there is no session yet.
- **Sanitized environment** (`buildSanitizedClaudeEnv` in `binary.ts`):
  - Removes `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT`, so `claude` still runs when the Iodine server was started from inside a Claude Code shell.
  - Removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`, so usage counts against the user's **Claude Code login/subscription** instead of Iodine's API key.
  - Appends the common install directories above to `PATH`.
- **Process lifecycle:**
  - Live children are tracked in a module-level `activeClaudeProcesses` set.
  - `ensureShutdownHooks()` registers `exit`, `SIGTERM` and `SIGINT` handlers once. They call `killAllClaudeCodeSubagents()` (SIGKILL) so dev-watcher restarts don't leave `claude` processes behind.
  - `abort()` sends SIGTERM, then SIGKILL 500 ms later if the process is still tracked.
  - `dispose()` aborts, clears listeners, and makes later `sendTurn` calls resolve with `error: 'Claude Code subagent was disposed.'`.

### Stream-JSON Handling

stdout is split into lines and each line is parsed as JSON. Lines that fail to parse are ignored.

| Event | Effect |
|-------|--------|
| Any event with a valid `session_id` (usually `system/init` first) | Stores `claudeSessionId` and forces a `state_snapshot`, so the manager saves the ID **before** the turn finishes. |
| `assistant` → `thinking` block | Appended to (or merged into) a `thought` UI block. Emits `thought_delta`. |
| `assistant` → `text` block | Pushed as a `text` UI block and collected for the final reply. Emits `text_delta`. |
| `assistant` → `tool_use` | Adds a pending `tool` UI block keyed by `id`, de-duplicated through `toolBlockById`. Emits `tool_call`. |
| `user` → `tool_result` | Fills in the matching tool block's `result` (via `extractToolResultPreview`, limited to 1500 characters) and `error`. Emits `tool_result`. |
| `result` | `result` becomes the fallback reply text. If `is_error: true`, it records `errors.join('; ')`, falling back to `result` or `'Claude Code returned an error.'`. |
| `rate_limit_event` (`rate_limit_info` / `rate_limits` / `rateLimits`) and rate-limit errors | Recorded to `~/.iodine/claude-code-quota.json` (`recordClaudeCodeRateLimit` / `recordClaudeCodeRateLimitError`; 6-hour stale fallback when `resetAt` is missing/unparseable) for `check_cli_quota` and Settings quota display. Passive checks never spawn `claude`; only Settings **Probe Claude Code Quota** runs a `--no-session-persistence --max-turns 1 --tools ""` live probe. |

`state_snapshot` events (`{ history, uiMessages, claudeSessionId? }`) are throttled to one every 200 ms. Text, tool, and session-ID events bypass the throttle.

**When the process closes:**

- Any leftover partial line is parsed.
- The turn's outcome depends on what happened:
  - **Aborted:** `_Subagent aborted._` is added and the error is `'Subagent aborted'`.
  - **`result` error:** the recorded error is returned.
  - **Non-zero exit code:** the error is `Claude Code exited with error: <last 4000 chars of stderr | exit code/signal>`.
  - **Otherwise:** the turn succeeds.
- If no `claude` binary can be resolved, the turn fails with "Claude Code CLI ("claude") is not installed or not on PATH. Open Settings → Assistant → Claude Code Setup to install and sign in." If `spawn` itself fails with `ENOENT`, the error says the CLI "was not found on PATH."
- The final reply is the joined text blocks, or the `result` text if there are none.
- If the last history entry is an unanswered `user` turn, a placeholder assistant entry (`[Previous turn ended before a reply was produced.]`) is inserted before the next user turn.

## Permissions, Capabilities & Delegation Levels

`RUNTIME_CAPABILITIES['claude-code']`: `canEditFiles`, `canWriteFiles`, `canReadFiles`, `canRunCommands` are `true`; `canFork` and `canUpdatePlanTask` are `false`.

Claude Code runs with `--dangerously-skip-permissions`, so it never waits on an approval prompt. The **only** restrictions are applied through `--disallowedTools`, computed by `computeClaudeCodeDisallowedTools(delegationLevel)` after `normalizeDelegationLevel` (non-numbers become 3, other values are clamped to 0–5):

| Delegation level | `--disallowedTools` |
|------------------|---------------------|
| 0, 3, 4, 5 | `Agent,Task` |
| 1 (Read-only Research), 2 (Verify & Ops) | `Agent,Task,Edit,Write,NotebookEdit,Bash(git commit *),Bash(git push *),Bash(git add *)` |

- `Agent` / `Task` are **always** blocked, so a Claude Code subagent can never start its own children. This matches `canFork: false`. The child prompt also says "You are running in headless Claude Code mode: you CANNOT fork further child subagents beneath you."
- Levels 1–2 approximate the local runtime losing `edit_file`, `write_file`, `git_commit`, and `git_sync` (plus `set_plan_step` at levels 1–2 and `append_plan_note` at level 1) in `computeAllowedSubagentTools`.
- The child's system prompt describes it as "a headless Claude Code CLI subagent filling the role of a local agent in this workspace" and tells it not to edit plan files under `~/.iodine`. It should report finished work to its parent, which updates the shared plan.
- **Advisory file conflict markers & attribution**: `SubagentManager` writes `~/.iodine/<workspace-md5>/file-markers/<subagentId>.json` and points the initial prompt at it, while watching live `tool_call` / `tool_result` events (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, etc.) to record conflict markers and Diff Mode line attribution (`onCliToolCall` / `onCliToolResult`). See [file-conflicts.md](./file-conflicts.md).

## Session ID Persistence, Resume & Audit

1. **Capture.** The first `session_id` in the stream is emitted in a `state_snapshot`. In `SubagentManager.ensureHandle`'s `onEvent` handler, a new valid ID is written to `session.record.claudeSessionId` and saved to disk immediately with `persist(session, true)`. `runTurn` saves the ID again from `SubagentTurnResult.claudeSessionId`.
2. **Storage.** `ConversationRecord.claudeSessionId` is stored in `~/.iodine/<workspace-md5>/conversations/<sub-id>.json`. Both it and the session ID read from the stream must pass `isValidId` (`/^[A-Za-z0-9_-]+$/`, at most 128 characters) before they are stored or passed to `--resume`.
3. **Follow-up turns.** `message_subagent` reuses the live handle, which already holds the ID, so the next turn runs `claude --resume <id>`.
4. **Resurrection.** After a server restart, `hydrateExistingDescendants` reloads child records. `ensureHandle` spawns a new handle with `claudeSessionId: session.record.claudeSessionId` and `initialHistory` / `initialUiMessages`, so the next turn resumes the same Claude Code session. Resurrection does not use up a new subagent slot.
5. **Reporting.** `claudeSessionId` is included in the `fork_subagent`, `message_subagent`, and `wait_subagent` tool results and in `list_subagents` summaries (`ExistingSubagentSummary`).
6. **User audit/resume.** The UI shows the ID and a resume command: `cd '<workspace>' && env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude --resume <id>`. The workspace path is single-quoted by `shellSingleQuote` in `buildClaudeResumeCommand`, and the `env -u` prefix keeps the resumed session on the Claude Code login (see **Enabling the Runtime**). **Open in Terminal** runs the same command without the `cd` in a new Iodine terminal tab.

## Transcript Synchronization

Turns the user continues outside Iodine (Claude Code console, IDE, or `claude --resume`) are written to Claude Code's own JSONL file. `syncClaudeCodeSessionRecord(workspacePath, record, options)` copies them back into the Iodine record.

**Locating the file** (`findClaudeSessionJsonl`):

- Looks for `<claudeProjectsDir>/<encodeClaudeProjectDir(workspacePath)>/<sessionId>.jsonl` first.
- Then tries the same path built from the workspace's `realpath`.
- Then scans every immediate subdirectory of `~/.claude/projects`.
- `encodeClaudeProjectDir` replaces each character outside `[A-Za-z0-9-]` with `-`.

**When sync runs:**

- `GET /api/conversations` (list) and `GET /api/conversations/:id`, followed by the Antigravity sync.
- `SubagentManager.hydrateExistingDescendants` (manager construction).
- `SubagentManager.ensureHandle` before spawning a `claude-code` handle that has a session ID.

**Sync rules:**

- No-op unless `record.runtime === 'claude-code'` and `claudeSessionId` is set.
- No-op when `isLiveRunning` is true. Callers pass `isSubagentActivelyRunning(...)` or `session.activeTurn !== null`, so a live turn in this process is never overwritten.
- `claudeSyncedAt` holds the JSONL file's `mtimeMs` (floored) from the last sync. If the file is not newer and the record already has history, the file is not re-parsed. The record is replaced only when the file is newer **or** the parsed history is longer.
- **Crash recovery:** a `status: 'running'` record that is not live counts as stale. If the transcript is missing or empty, the status becomes `'aborted'`. Otherwise the transcript is synced and the status becomes `'completed'` (last entry is from the assistant) or `'aborted'`.
- `timestamp` moves forward to the newest entry. The result is saved with `saveConversationRecord` unless `persist: false` is passed. Save failures are ignored.

**Parsing** (`parseClaudeSessionJsonl`):

- Skips lines that are not JSON, entries with `isMeta` or `isSidechain` set (so Claude Code's own sub-agent sidechains are excluded), and any entry type other than `user` / `assistant`.
- Groups consecutive assistant entries, including `tool_use` → `tool_result` round trips, into **one assistant UI message per user turn**, the same shape native subagents produce.
- `tool_result` content is attached to its `tool_use` block, not shown as a user message.
- Consecutive identical text blocks are de-duplicated. Assistant turns made only of tool calls get the history text `[Completed tool actions]`.
- UI message IDs are `cc-u-<uuid>` / `cc-a-<uuid>`, falling back to a sequence number.

## Secret Redaction

| Path | What is redacted |
|------|------------------|
| Live stream (`runtime.ts`), when `SubagentSpawnParams.redactSecrets` is true (from the manager's `redactSecrets` option) | Thinking text, assistant text, tool-result previews, and the final reply text. |
| Transcript sync (`parseClaudeSessionJsonl`), on by default (`redactSecrets !== false`) | User text, assistant text, thinking, **tool inputs** (recursively through `redactValue`), and tool-result previews. |
| Routes | `GET /api/conversations[/:id]` redact unless `?redactSecrets=false`. The client sends the user's `privacy.redactSecrets` setting. |

All redaction calls `redactSecrets()` from `server/src/services/redactSecrets.ts`. **Limitation:** redaction only covers what Iodine stores and passes back to the parent agent. It cannot filter what the `claude` process reads from disk and sends to Anthropic. The Settings note says this explicitly.

## Client UI & Settings

- **Settings** (`client/src/settings/schema.ts`): the `assistant.subagentModels` multiselect includes `{ value: 'claude-code', label: 'Claude Code', group: 'Claude Code', badge: 'Claude Code', badgeVariant: 'claude-code', note: … }`. The note says it uses the Claude Code login quota, saves the session ID for console resume, cannot fork children, and cannot intercept what Claude Code sends to Anthropic. `SettingRow.tsx` gives that group an orange accent and renders the option with `data-claude-code-option="true"`.
- **Tool blocks** (`CodingAssistant.tsx` `ToolBlock`): a `fork_subagent` call with `model` or `runtime` set to `'claude-code'`, or a block linked to a known Claude Code subagent, gets an orange left border and a **Claude Code** pill.
- **Conversation tree** (`ConversationTreeList.tsx`): `isClaudeCodeConversation` matches on `runtime`, `model`, or `provider` being `'claude-code'`.
  - Rows show the Claude model the subagent runs (`· claude-opus-5-5`), but not the legacy `claude-code` placeholder.
  - Rows get `data-claude-code="true"`, orange status colouring, optional role badge (`RoleAvatar` + title), a `running` badge, and a `✕ error` / `✕ aborted` badge (`data-testid="claude-error-badge-<id>"`).
  - `AgentTree` (`client/src/components/right/AgentTree.tsx`) renders Claude Code nodes in `--color-claude-code` and maps Claude Code tools (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `Read`, `NotebookRead`, `Grep`, `Glob`, `LS`, `WebFetch`, `WebSearch`, `Bash`, `Task`, `Agent`, `TodoWrite`) to live activity verbs.
  - A keyboard-accessible **GET ID** control (titled "Copy Claude Code ID or resume command") calls `onGetClaudeSessionId` and stops propagation, so the row is not selected.
- **Subagent inspector** (`CodingAssistant.tsx`): the header of a read-only Claude Code subagent has two buttons:
  - **↻ Sync** calls `syncViewingClaudeSubagent`, which re-fetches `GET /api/conversations/:id` and so triggers a server sync. It is disabled while the subagent's turn is running.
  - An ID button opens `ClaudeSessionIdDialog`.
- **Automatic sync:**
  - Opening a non-running Claude Code subagent (`handleOpenSubagentById`, `handleLoadConversation`) syncs it.
  - `window` `focus` and `visibilitychange` re-sync the subagent being viewed. If none is being viewed and the conversation list is open, they refresh the list. This picks up turns the user added in the terminal before returning to Iodine.
- **`ClaudeSessionIdDialog`**: shows the **Session ID**, the workspace-scoped resume command, **Copy ID** / **Copy Command** (falling back to `execCommand('copy')`), **Open in Terminal** (through `runCommandInTerminal`), and closes on Escape. The same component handles Antigravity when `provider='antigravity'`.

## Limitations

- **One process per turn.** Each turn starts a new `claude` process and relies on `--resume`. Nothing stays running between turns.
- **No Iodine tool bridge.** The runtime ignores `allowedTools` and `onRpc`. The child uses Claude Code's built-in tools (`Read`, `Edit`, `Bash`, …), not Iodine's. Iodine-only tools (`set_plan_step`, `append_plan_note`, `fork_subagent`, …) are unavailable, which matches `canUpdatePlanTask: false` / `canFork: false`. The child prompt says so explicitly ("You CANNOT update plan task progress yourself…") and asks the child to report finished steps so the parent can mark them.
- **No Iodine approval prompts.** `--dangerously-skip-permissions` means Claude Code commands do not go through Iodine's terminal approval rules, edit snapshots, or the **Revert** button. That is why forking requires global auto-approve.
- **Levels 1–2 are best-effort.** Only `Edit`, `Write`, `NotebookEdit`, and `git commit|push|add` are blocked. Other `Bash` commands (shell redirection, `rm`, `sed -i`, …) can still change files.
- **System prompt only on the first turn.** `--append-system-prompt` and `-n` are not sent again on `--resume`. Later turns rely on whatever Claude Code keeps in the session.
- **Live tool inputs are not redacted.** `tool_use.input` shown during a live turn is not redacted. Inputs are redacted the next time the record is loaded from the transcript.
- **Abort and stdin.** A partially streamed turn that is aborted keeps its partial blocks. `stdin` errors are swallowed and reported through the process `close` / `error` handlers.
- **Transcript location.** Sync depends on Claude Code's `~/.claude/projects/<encoded-path>/<id>.jsonl` layout. If that layout changes, sync stops quietly and the stored record is returned unchanged.
- **No live view of external turns.** Turns made in the Claude Code console only appear after a sync trigger (list/open, focus, **↻ Sync**, or the next Iodine turn).

## Tests

**`server/tests/claudeCodeSubagent.test.ts`** (Vitest). It uses a fake executable `fake-claude.mjs` that emits `stream-json` and logs argv, stdin, `CLAUDECODE`, and `ANTHROPIC_API_KEY` presence to `.fake-claude-invocations.jsonl`.

| Test | Covers |
|------|--------|
| disallows nested subagent tools always and file editing + git write tools at delegation levels 1 and 2 | `computeClaudeCodeDisallowedTools`, `buildClaudeCodeArgs` |
| resolves claude-code model, surfaces guidance to parent, and prevents nested forking in prompt | `resolveSubagentModel`, `buildParentSubagentGuidance`, `buildSubagentSystemPrompt`, capabilities |
| forks a Claude Code subagent, persists session ID, resumes across turns/restarts, and syncs external IDE turns | End to end through `SubagentManager`: flags, env sanitization, `--resume`, resurrection after the manager is recreated, external JSONL sync |
| picks the Claude Code model only from the approved Claude pool and passes it to --model on every turn | `resolveClaudeCodeModel`, parent guidance, `--model` on fork and resume, legacy and malformed IDs |
| refuses runtime="claude-code" when Claude Code is not checked in allowedModels | Settings check |
| parses Claude Code JSONL transcripts with grouped tool_use + tool_result blocks and skips meta/sidechain lines | `parseClaudeSessionJsonl` |
| survives EPIPE cleanly when claude exits immediately before reading a large prompt | stdin error handling |
| redacts secrets in synced Claude Code transcripts by default (text, thinking, tool input, tool result) | Redaction during sync |
| recovers a stale running status left by a crash and syncs external turns, while skipping live-running turns | `isLiveRunning` and stale `running` recovery |
| probes missing, signed-out, signed-in, and ~/.local/bin/claude off-PATH binaries cleanly | `probeClaudeCodeStatus`, `resolveClaudeExecutable` |

Additional unit and integration coverage for quota, roles, conflict markers, and Agent Tree lives in `server/tests/subagentQuota.test.ts`, `server/tests/subagentRoles.test.ts`, `server/tests/fileConflictGuard.test.ts`, and `client/src/components/right/AgentTree.test.tsx`.

**Client:**
- `client/src/components/right/ConversationTreeList.test.tsx` checks orange rows and error badges, that **GET ID** does not select the row, and the `ClaudeSessionIdDialog` resume command plus Copy / Open in Terminal actions.
- `client/src/components/settings/SettingsPage.test.tsx` checks that toggling the Claude Code option updates `assistant.subagentModels`.

Run:

```bash
cd server && npx vitest run tests/claudeCodeSubagent.test.ts
cd client && npx vitest run src/components/right/ConversationTreeList.test.tsx src/components/settings/SettingsPage.test.tsx
```
