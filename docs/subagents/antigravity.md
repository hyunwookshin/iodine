# Antigravity CLI (`agy`) Subagent Provider

Iodine supports running the headless **Antigravity CLI** (`agy`) as a subagent runtime (`runtime: "antigravity"`, settings model option `ANTIGRAVITY_MODEL_ID = "antigravity"`). An Antigravity subagent operates directly in the workspace like a local coding agent, uses your signed-in Google/Workspace Antigravity account quota instead of API-key billing, persists its Antigravity conversation ID for resumable follow-ups and external terminal auditing, and synchronizes external turns back into Iodine's conversation view. See [README.md](./README.md) for cross-runtime orchestration, background wake-up, and quota optimization policy.

---

## Architecture & File Map

| Layer | File | Responsibility |
|-------|------|----------------|
| Binary discovery & auth | `server/src/services/subagents/antigravity/binary.ts` | Locates `agy`, sanitizes env vars for account-quota auth, checks `PATH` status, and probes version/login status. |
| Headless runtime | `server/src/services/subagents/antigravity/runtime.ts` | Spawns `agy` with `stream-json`, enforces delegation settings and no-nested-fork rules, streams blocks, and manages process lifecycle. |
| Transcript sync | `server/src/services/subagents/antigravity/transcript.ts` | Locates and parses Antigravity `transcript.jsonl` files, strips prompt/output wrappers, redacts secrets, and recovers stale `'running'` records. |
| Barrel export | `server/src/services/subagents/antigravity/index.ts` | Re-exports binary, runtime, and transcript APIs. |
| Runtime registry & types | `server/src/services/subagents/runtimeRegistry.ts`, `server/src/services/subagents/types.ts` | Registers `AntigravitySubagentRuntime`, defines `ANTIGRAVITY_MODEL_ID` (`'antigravity'`), `ANTIGRAVITY_MODEL_SPEC`, and `RUNTIME_CAPABILITIES.antigravity`. |
| Orchestration & prompts | `server/src/services/subagents/subagentManager.ts`, `server/src/services/subagents/subagentPrompt.ts`, `server/src/services/fileTools.ts` | Routes `fork_subagent` / `message_subagent`, persists `antigravityConversationId`, syncs external transcripts on hydration/resume, and injects parent/child rules. |
| Storage & routes | `server/src/services/conversationStore.ts`, `server/src/routes/antigravity.ts`, `server/src/routes/conversations.ts`, `server/src/routes/subagentQuota.ts`, `server/src/app.ts` | Stores `antigravityConversationId` / `antigravitySyncedAt` / `role` / `forkToolCallId`, exposes `/api/antigravity/status`, `/api/antigravity/test-run`, and `/api/subagents/quota*`, and runs read-time transcript sync. |
| Quota & conflict/attribution guards | `server/src/services/subagents/quota.ts`, `server/src/services/subagents/fileConflictGuard.ts`, `server/src/services/attribution/observe.ts` | Checks `agy usage --json` Gemini quota windows, writes advisory marker files for `agy`, and tracks `EXTERNAL_CLI_WRITE_TOOL_NAMES` for conflict markers and Diff Mode line attribution. |
| Client API & settings | `client/src/api/antigravity.ts`, `client/src/api/subagentQuota.ts`, `client/src/api/conversations.ts`, `client/src/settings/schema.ts`, `client/src/components/settings/SettingRow.tsx`, `client/src/components/settings/SettingsPage.tsx`, `client/src/components/settings/CliQuotaStatusPanel.tsx` | Exposes `assistant.subagentModels` option for `antigravity`, API clients, **Setup & Verify…** trigger, and quota status cards. |
| Client UI & dialogs | `client/src/components/settings/AntigravitySetupDialog.tsx`, `client/src/components/right/ClaudeSessionIdDialog.tsx`, `client/src/components/right/ConversationTreeList.tsx`, `client/src/components/right/AgentTree.tsx`, `client/src/components/right/CodingAssistant.tsx`, `client/src/index.css` | Guided 3-step setup wizard, `GET ID` resume modal, indigo theme tokens, tree/agent-tree badges and activity verbs, read-only inspector, and focus-triggered transcript sync. |
| Tests | `server/tests/antigravitySubagent.test.ts`, `server/tests/subagentQuota.test.ts`, `server/tests/subagentRoles.test.ts`, `server/tests/fileConflictGuard.test.ts`, `client/src/components/settings/SettingsPage.test.tsx`, `client/src/components/right/ConversationTreeList.test.tsx`, `client/src/components/right/AgentTree.test.tsx` | Unit and integration coverage for binary discovery, env sanitization, flags, nested-fork termination, model/role/quota handling, conflict markers, transcript sync, setup wizard, and resume dialog. |

---

## Binary Discovery & Auth Probing

Implemented in `server/src/services/subagents/antigravity/binary.ts`.

### Executable Resolution (`resolveAgyExecutable`)

`resolveAgyExecutable(override?)` locates the `agy` binary (`agy.exe` on `win32`) in the following priority order:

1. Explicit `override` argument (used by `AntigravityRuntimeOptions.executable` and `AntigravityRouterOptions.executable`, mainly for isolated tests).
2. `process.env.IODINE_AGY_BIN` environment variable.
   - If the override/env value is an absolute path or contains a path separator, it is verified as an executable file (`fs.statSync` + `fs.accessSync(..., fs.constants.X_OK)` on non-Windows) and returns `null` if invalid.
   - Otherwise it is returned as a bare command name.
3. Directories in `process.env.PATH`, followed by `COMMON_BIN_DIRS` (deduplicated):
   - `~/.gemini/bin` (Antigravity's own installer default)
   - `~/.local/bin`
   - `/opt/homebrew/bin`
   - `/usr/local/bin`
   - `~/bin`

`isExecutableOnPath(executablePath)` checks whether the resolved executable's directory is currently present in `process.env.PATH`. When `agy` is found in `~/.gemini/bin/agy` but not yet on `PATH`, Iodine invokes the full path directly while the setup wizard offers an optional **Add to PATH** action (`~/.gemini/bin/agy install`).

### Status Probing (`probeAgyStatus`)

`probeAgyStatus(executableOverride?)` returns an `AgyStatus` object:

```ts
export interface AgyStatus {
  installed: boolean;
  executablePath: string | null;
  onPath: boolean;
  version: string | null;
  authenticated: boolean;
  authDetail: string;
}
```

Probing steps (both executed with `buildSanitizedAgyEnv()`):
1. Resolves the executable via `resolveAgyExecutable`. If missing, returns `installed: false`.
2. Runs `<agy> --version` (5-second timeout, 256 KB buffer). If launching fails with `ENOENT`, returns `installed: false`; otherwise extracts the first line as `version`.
3. Runs `<agy> login --status` (6-second timeout). Exit code `0` sets `authenticated: true`; stdout/stderr is combined into `authDetail`.

---

## Quota & Environment Handling

`buildSanitizedAgyEnv()` (`server/src/services/subagents/antigravity/binary.ts`) prepares the environment passed to both probing commands and spawned `AntigravitySubagentRuntime` processes:

- **Strips API key environment variables** so `agy` authenticates against the user's signed-in Antigravity Google/Workspace account quota rather than falling back to bring-your-own-key (BYOK) API billing:
  - `GEMINI_API_KEY`
  - `GOOGLE_API_KEY`
  - `GOOGLE_GENAI_API_KEY`
- **Extends `PATH`** by appending any missing `COMMON_BIN_DIRS` entries (`~/.gemini/bin`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `~/bin`) using `;` on `win32` and `:` on Unix.

### Quota Probing (`checkAntigravityQuota`)

Implemented in `server/src/services/subagents/quota.ts`:

- Runs `<agy> usage --json` (8-second timeout, 512 KB buffer) with `buildSanitizedAgyEnv()`, caching live results in memory for 60 seconds (`AGY_CACHE_TTL_MS`, bypassed by `forceRefresh`).
- `parseAgyUsageOutput` parses structured JSON (`command.data.groups`, `buckets`, `windows`, `quotas`, `models`, `limits`) and falls back to plain-text percentage lines.
- `filterAntigravityGeminiWindows` evaluates quota risk strictly against Gemini windows (excluding 3P/Claude/GPT/OpenAI/Anthropic buckets whenever Gemini windows are present), because Antigravity subagents only run Gemini models.
- Surfaced via `check_cli_quota`, `GET /api/subagents/quota`, `POST /api/subagents/quota/refresh`, and Settings → Assistant → Optimize Subscription Usage (`CliQuotaStatusPanel`). See [README.md](./README.md#cli-quota-checking--subscription-optimization).

---

## Runtime Invocation, CLI Flags & Delegation Settings

Implemented in `server/src/services/subagents/antigravity/runtime.ts`.

### CLI Arguments (`buildAntigravityArgs`)

Every headless invocation includes these base flags:

```text
--output-format stream-json --dangerously-skip-permissions --disable-slash-commands
```

Additional flags depend on delegation level, session resume state, and prompt size:

| Condition | Flags Added | Notes |
|-----------|-------------|-------|
| Delegation levels `1` or `2` | `--settings <JSON>` | Built by `buildAntigravitySessionSettings(level)` (see table below). |
| Delegation level `1` | `--sandbox` | Runs `agy` with its terminal restrictions enabled (the CLI's own description). It is not a read-only guarantee. |
| Gemini model selected (`agyModel` set) | `--model <agyModel>` | Mapped from Iodine's Gemini ID via `matchAgyModelId`; passed on every turn, including resumes. |
| Resuming existing session | `--conversation <id>` | Added when `conversationId` is present and passes `isValidId`. |
| Prompt `<= 16 KB` (`MAX_INLINE_PROMPT_BYTES`) | `-p <prompt>` | Passed inline; `stdinPayload` is `null`. |
| Prompt `> 16 KB` | `-p "Follow the instructions provided on standard input."` | Full prompt is written to `child.stdin` to stay below OS `argv` limits. A no-op `error` listener on `child.stdin` prevents uncaught `EPIPE` if `agy` exits early. |

### Model Selection

An Antigravity subagent runs a Gemini model chosen **only from the Gemini models approved** in **Settings → Assistant → Allowed subagent models**:

- `SubagentManager.forkSubagent` calls `resolveAntigravityGeminiModel(requestedModel, allowedModels, role?.sophistication)` (`types.ts`): the requested model if it is an approved Gemini model, otherwise the approved Gemini model matching the role's sophistication (via `pickModelForSophistication`, or `approvedGemini[0]` when no role is used), otherwise the Settings fallback `gemini-4-hydrogen`. A requested non-Gemini model is never used.
- The record stores Iodine's own ID (`model: 'gemini-4-neon'`, with `runtime` and `provider` still `'antigravity'`), so the ID matches the Settings pool (and the tool preview label is `Antigravity CLI · <label>`).
- Each turn, the runtime maps that ID to agy's with `matchAgyModelId` against `listAgyModels` (`agy models`, 20-second timeout, cached per executable with failed lookups evicted so the next turn retries): exact ID, then `<id>-high` (agy's default effort), then any `<id>-*`, then the same without the version number. That last step covers `gemini-4-helium` → `gemini-helium-high`. `--model` is passed on every turn, including resumes.
- If no agy model matches, the turn fails with the list of agy's Gemini models instead of running something outside the pool.
- The parent's guidance lists the approved Gemini IDs it may pass as `model` with `runtime: "antigravity"`.
- Records created before model selection keep `model: 'antigravity'`, and their turns get no `--model`, so agy's default is used.

### Delegation Level Mapping (`buildAntigravitySessionSettings`)

Antigravity's `--settings` flag accepts `permissions.deny` rules using its supported permission categories (`write_file` and `command`):

| Delegation Level | `--sandbox` | `--settings` `permissions.deny` |
|------------------|-------------|---------------------------------|
| `1` (Research) | Yes | `write_file(*)`, `command(git commit)`, `command(git push)`, `command(git add)`, `command(rm)`, `command(mv)` |
| `2` (Verify & Ops) | No | `write_file(*)`, `command(git commit)`, `command(git push)`, `command(git add)` |
| `0`, `3`, `4`, `5` | No | *(none — `buildAntigravitySessionSettings` returns `null`)* |

> `write_file(*)` in Antigravity covers both `write_file` and `edit_file`.

### System Prompt Injection

On the **initial turn** (when `antigravityConversationId` is not yet known and `params.systemPrompt.trim()` is non-empty), `AntigravitySubagentRuntime` wraps the first user message with Iodine's subagent instructions:

```xml
<subagent_instructions>
...generated by buildSubagentSystemPrompt()...
</subagent_instructions>

<user message>
```

On **follow-up turns** (once `antigravityConversationId` is captured), only the raw follow-up `message` is sent because `agy --conversation <id>` retains the prior session context.

### Stream-JSON Event Parsing & Process Lifecycle

`AntigravitySubagentRuntime.spawn()` spawns `agy` with `cwd: params.workspacePath || process.cwd()`, `env: buildSanitizedAgyEnv()`, and `stdio: ['pipe', 'pipe', 'pipe']`. It parses newline-delimited JSON from `stdout`:

- **`init` / `system`**: captures `conversation_id` (or `session_id`) immediately and forces a `state_snapshot` emit so the ID is persisted to disk even before the turn finishes.
- **`step_update`**:
  - Checks for forbidden nested subagent activity first (see [No-Nested-Fork Enforcement](#no-nested-fork-enforcement)).
  - **Tool steps** (`step_type === 'TOOL'` or string `tool_name`): records tool calls (`tool_info.parameters` / `args` / `input`) and emits `tool_call`; when `state` is `DONE`/`COMPLETED`/`ERROR`/`FAILED` or `tool_info.output`/`error` is present, records a truncated preview (1,500 chars via `extractAgyPreview`) and emits `tool_result`.
  - **Thinking**: appends `thought_delta`, `thinking`, or `THINKING`/`THOUGHT` `content` blocks and emits `thought_delta`.
  - **Text**: appends `text_delta` or `TEXT_RESPONSE`/`TEXT`/`PLANNER_RESPONSE` `text`/`content` blocks and emits `text_delta`.
  - **Alternate schemas**: also handles `tool_calls` / `tool_call` arrays and `TOOL_RESULT` / `tool_result` records.
- **`result`**: captures `conversation_id` / `session_id`, stores `response` (or string `evt.result`) as fallback text if no text deltas were streamed, and flags errors when `is_error === true` or `status` is `ERROR`/`FAILED`.
- **`error`**: records `evt.message` or `evt.error`.
- **Non-JSON lines**: collected as fallback plain output if no structured text was emitted.

Process cleanup and shutdown safety:
- Active child processes are tracked in `activeAgyProcesses`.
- Process-level `exit`, `SIGTERM`, and `SIGINT` hooks invoke `killAllAntigravitySubagents()` (`SIGKILL`).
- `handle.abort()` and `handle.dispose()` send `SIGTERM`, escalating to `SIGKILL` after 500 ms (`.unref()`-ed timer) if the process is still tracked.
- `state_snapshot` updates are throttled to at most once every 200 ms during text/thought streaming, and emitted immediately on conversation ID capture, tool calls/results, and turn completion.

---

## No-Nested-Fork Enforcement

Antigravity CLI subagents cannot fork child subagents. Only the runtime stream guard (item 3) actually stops `agy`: items 1 and 2 shape Iodine's own tools and prompts, and `agy` uses its own built-in tools regardless.

1. **Capabilities & tool filtering (`server/src/services/subagents/types.ts`)**:
   `RUNTIME_CAPABILITIES.antigravity` sets `canFork: false` and `canUpdatePlanTask: false` (while `canReadFiles`, `canEditFiles`, `canWriteFiles`, and `canRunCommands` are `true`). `computeAllowedSubagentTools` removes `SUBAGENT_ORCHESTRATION_TOOLS` (`fork_subagent`, `wait_subagent`, `message_subagent`, `list_subagents`, `check_cli_quota`) and `SUBAGENT_PLAN_PROGRESS_TOOLS` (`set_plan_step`, `append_plan_note`).
2. **System prompts (`server/src/services/subagents/subagentPrompt.ts`)**:
   - `buildParentSubagentGuidance` informs the parent that `antigravity` cannot fork further child subagents.
   - `buildSubagentSystemPrompt` explicitly tells the child it is running in headless Antigravity CLI (`agy`) mode, cannot fork further child subagents, and must not directly edit plan files under `~/.iodine`.
3. **Runtime stream guard (`server/src/services/subagents/antigravity/runtime.ts`)**:
   Because Antigravity's `--settings` permission deny categories (`write_file`, `command`) do not block Antigravity's built-in subagent tools, `AntigravitySubagentRuntime` inspects every `step_update` in the `stream-json` output. If `step_type` is `"SUBAGENT"` (case-insensitive) or `tool_name` / `name` matches `FORBIDDEN_NESTED_SUBAGENT_TOOLS`:
   - `invoke_subagent`
   - `define_subagent`
   - `manage_subagents`
   - `browser_subagent`

   the runtime immediately terminates the child process (`killChild(activeChild)`) and fails the turn with:
   `Antigravity subagent attempted to fork a nested subagent (<tool>), which is not permitted. Terminated immediately.`

   Caveats, verified against `agy` 1.6.2:
   - The guard reacts to the first subagent step, so Antigravity has already created the child conversation (an empty folder under `brain/`) by the time the process is killed. In testing the child never ran a step.
   - Killing the process only stops the agent when `agy` runs it in-process. If a shared CLI server is running (`agy server start`), the CLI attaches to it and the agent may outlive the client.

---

## Conversation ID Persistence, Resurrection & Audit Flow

### Persisted Schema

`ConversationRecord` (`server/src/services/conversationStore.ts` and `client/src/api/conversations.ts`) stores Antigravity metadata alongside standard subagent fields:

- `runtime: 'antigravity'`
- `provider: 'antigravity'`
- `model: string` — the chosen approved Gemini model ID (e.g. `'gemini-4-neon'`, falling back to `'gemini-4-hydrogen'`), or `'antigravity'` on legacy records created before model selection
- `antigravityConversationId?: string` — validated with `isValidId` (`^[A-Za-z0-9_-]+$`, max 128 chars)
- `antigravitySyncedAt?: number` — last synced `mtimeMs` of Antigravity's `transcript.jsonl`
- `role?: SubagentRole` and `forkToolCallId?: string` — copied role (for resurrection/display) and parent `fork_subagent` tool call link

### Concurrent File Conflicts & Line Attribution

Because `agy` uses its own file tools rather than Iodine's RPC tools, `FileConflictGuard` is advisory for Antigravity subagents: `SubagentManager` maintains `~/.iodine/<workspace-md5>/file-markers/<subagentId>.json` and points the initial prompt at it, while watching live `tool_call` / `tool_result` events matching `EXTERNAL_CLI_WRITE_TOOL_NAMES` (`write_file`, `edit_file`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`, etc.) to record conflict markers and Diff Mode line attribution (`onCliToolCall` / `onCliToolResult`). See [file-conflicts.md](./file-conflicts.md).

Records are saved under `~/.iodine/<md5(workspacePath)>/conversations/<id>.json`.

### Forking & Resurrection (`SubagentManager`)

In `server/src/services/subagents/subagentManager.ts`:
- **Forking**: A parent invokes `fork_subagent` with `model: "antigravity"` or `runtime: "antigravity"`.
  - Requires `autoApproveAll === true`, planning mode inactive, depth/quota within limits, and `'antigravity'` enabled in `config.allowedModels` (if `runtime: "antigravity"` is passed when disabled, `forkSubagent` returns an error instructing the user to enable it in Settings).
  - As soon as `state_snapshot` emits a new `antigravityConversationId`, `SubagentManager` persists the record to disk immediately.
  - `antigravityConversationId` is returned in `fork_subagent`, `message_subagent`, `wait_subagent`, and `list_subagents` tool results.
- **Follow-up / Resurrection**: Calling `message_subagent` on an existing Antigravity child reuses its persisted `antigravityConversationId` via `agy --conversation <id>` without consuming a new subagent quota slot.
  - Before spawning a fresh handle, `ensureHandle` runs `syncAntigravitySessionRecord` so any turns performed externally in `agy` terminal are pulled in first.
  - Model overrides on resurrection (`input.model`) are ignored for `antigravity` (and `claude-code`) sessions to preserve CLI session continuity.

### Interactive Audit & Resume in Terminal

From either `ConversationTreeList` or the read-only subagent header in `CodingAssistant`, clicking **GET ID** opens `ClaudeSessionIdDialog` (`client/src/components/right/ClaudeSessionIdDialog.tsx`) with `provider="antigravity"`:

- Displays the raw **Conversation ID** (`Copy ID`).
- Displays a workspace-scoped **Resume Command** built by `buildClaudeResumeCommand`:
  ```sh
  cd '<workspacePath>' && agy --conversation <conversationId>
  ```
- Provides **Open in agy Terminal**, which launches `agy --conversation <conversationId>` (using the absolute path, such as `'~/.gemini/bin/agy'`, when `GET /api/antigravity/status` reports `onPath: false`) directly inside Iodine's integrated terminal tray (`runCommandInTerminal`).
- Note that `agy` CLI terminal sessions are separate from Antigravity IDE. Any new turns made in the terminal are automatically synced back into Iodine when you return.

---

## Transcript Synchronization & Secret Redaction

Implemented in `server/src/services/subagents/antigravity/transcript.ts` and wired into `server/src/routes/conversations.ts`, `server/src/services/subagents/subagentManager.ts`, and `client/src/components/right/CodingAssistant.tsx`.

### Locating Transcripts

- `defaultAgyBrainDirs()` searches in order:
  1. `~/.gemini/antigravity-cli/brain`
  2. `~/.gemini/antigravity/brain`
- `findAgyTranscriptJsonl(conversationId, brainDirs?)` checks `<brainDir>/<conversationId>/` and then `<brainDir>/<conversationId>/.system_generated/logs/`, preferring `transcript_full.jsonl` over `transcript.jsonl` in each.
- `transcript.jsonl` cuts long entries in the middle (`<truncated N bytes>`), which can remove the closing `</subagent_instructions>` tag. `transcript_full.jsonl` has the same format with complete entries. Records already synced from the truncated file (first user message still starting with `<subagent_instructions>`) are re-parsed on the next sync even if the file is not newer.

### Parsing Real Antigravity Transcripts (`parseAgyTranscriptJsonl`)

Antigravity's `transcript.jsonl` entries are mapped into Iodine's `history` (`ChatMessage[]`) and `uiMessages` (`AgyUiMessage[]`):

1. **User steps** (`USER_INPUT`, `USER_EXPLICIT`, `USER`, or `role: "user"`):
   - `extractCleanAgyUserMessage` extracts inner text from `<USER_REQUEST>...</USER_REQUEST>` (discarding `<ADDITIONAL_METADATA>` and `<USER_SETTINGS_CHANGE>` blocks) and strips Iodine's leading `<subagent_instructions>...</subagent_instructions>` preamble so synced views match live views.
2. **Model / assistant steps** (`PLANNER_RESPONSE`, `MODEL`, `role: "assistant"`, `THINKING`, `TEXT_RESPONSE`, `TOOL_CALL`, `TOOL_RESULT`):
   - Extracts `thought` / `thinking` into `{ type: 'thought' }` blocks.
   - Extracts text `content` / `text` / `response` into `{ type: 'text' }` blocks and `history`.
   - Extracts `tool_calls` / `tool_call` into `{ type: 'tool' }` blocks, unwrapping JSON-encoded string values inside `args` (e.g. `"\"/path/file.ts\""` → `"/path/file.ts"`) via `normalizeAgyToolArgs`. Any tool block without an inline `result`/`output` is pushed onto a FIFO `pendingToolQueue`.
3. **Tool output steps** (`type: "GENERIC"`):
   - Pops the next pending tool block from `pendingToolQueue` (FIFO) rather than treating `GENERIC` content as assistant reply text.
   - Strips leading `Created At:` / `Completed At:` headers via `stripAgyGenericOutputHeader`, truncates to 1,500 chars, and marks `error: true` when `exit_code !== 0`, `status` is `ERROR`/`FAILED`, or `entry.error` is truthy.

### Sync Triggers & Stale `'running'` Crash Recovery (`syncAntigravitySessionRecord`)

Sync runs automatically on:
- `GET /api/conversations` and `GET /api/conversations/:id` (`server/src/routes/conversations.ts`)
- `SubagentManager.hydrateExistingDescendants()` and `SubagentManager.ensureHandle()`
- Client-side in `CodingAssistant.tsx`: when opening a non-running Antigravity subagent, when clicking **↻ Sync**, or when the browser window regains `focus` / `visibilitychange` (`visible`).

Sync guards and crash recovery:
- **Live-run guard**: Skips sync completely when `isLiveRunning` is `true` (checked via `isSubagentActivelyRunning(workspacePath, record.id)`) so in-flight streaming state is never overwritten.
- **Mtime short-circuit**: If not recovering a stale `'running'` record and `Math.floor(stat.mtimeMs) <= record.antigravitySyncedAt` (with non-empty `history`), returns the existing record without re-parsing.
- **Crash recovery**: If `record.status === 'running'` on disk while `isLiveRunning === false` (e.g., after a hard server crash):
  - Missing or empty transcript → transitions status to `'aborted'` and persists.
  - Parsed transcript ending with an `assistant` message → transitions status to `'completed'`; otherwise `'aborted'`, updating `history`, `uiMessages`, `timestamp`, and `antigravitySyncedAt`.

### Secret Redaction & Privacy Boundary

- **Live runtime**: When `params.redactSecrets` is `true`, `AntigravitySubagentRuntime` runs `redactSecrets` (from `server/src/services/redactSecrets.ts`) on streamed text, thoughts, recursive tool input objects, tool outputs, and final response text before storing in `history`/`uiMessages` or emitting UI events.
- **Synced transcripts**: `parseAgyTranscriptJsonl` and `syncAntigravitySessionRecord` redact secrets by default (`options.redactSecrets !== false`). `GET /api/conversations` and `GET /api/conversations/:id` respect `?redactSecrets=false` (driven by the user's `privacy.redactSecrets` setting).
- **Important limitation**: As noted in `client/src/settings/schema.ts`, Iodine's secret firewall redacts live UI output and synced transcripts stored locally in Iodine, but **cannot intercept** files or command output that the external `agy` CLI reads directly and sends to Google.

---

## HTTP API Routes

Defined in `server/src/routes/antigravity.ts` and mounted under `/api` in `server/src/app.ts`:

| Method & Path | Request | Response | Behavior |
|---------------|---------|----------|----------|
| `GET /api/antigravity/status` | — | `AgyStatus` JSON (HTTP 500 with fallback `AgyStatus` on unexpected error) | Calls `probeAgyStatus(options.executable)`. |
| `POST /api/antigravity/test-run` | `{ workspacePath?: string }` | `{ ok: true, conversationId, response }` or `{ ok: false, conversationId?, error }` | Verifies `agy` is installed, spawns `AntigravitySubagentRuntime` (at default delegation level 3, without `--settings`/`--sandbox`) with a read-only system prompt (`'Respond concisely without modifying any files or running commands.'`), sends `'Reply with exactly: AGY_OK'` with `redactSecrets: true` and a 45-second abort timeout, then disposes the handle. |

Client wrappers live in `client/src/api/antigravity.ts` (`fetchAntigravityStatus`, `runAntigravityTestRun`).

---

## Settings, Setup Wizard & Client UI

### Settings Integration

- **Schema** (`client/src/settings/schema.ts`):
  - `assistant.subagentModels` includes `ANTIGRAVITY_MODEL_ID` (`'antigravity'`), labeled **Antigravity CLI**, grouped under `Antigravity CLI` with badge `'Antigravity'` (`badgeVariant: 'antigravity'`). It is **disabled by default** (not in `DEFAULT_SUBAGENT_MODEL_SET`).
  - Related settings that govern Antigravity subagents: `assistant.autoApproveCommands` (prerequisite to fork/resurrect), `assistant.subagentDelegationLevel` (0–5, controls `--sandbox` and `--settings`), `assistant.subagentMaxDepth`, `assistant.subagentMaxCount`, `assistant.optimizeSubscriptionUsage`, `assistant.subagentRoles`, and `privacy.redactSecrets`.
- **Settings row** (`client/src/components/settings/SettingRow.tsx`):
  - Renders the Antigravity option with indigo styling (`data-antigravity-option="true"`) alongside a **Setup & Verify…** button (`data-testid="open-antigravity-setup"`) that opens `AntigravitySetupDialog`.
  - `SettingsPage` threads `workspacePath` and `onRunInTerminal` into `SettingRow` so setup commands can run directly in Iodine's terminal tray.

### 3-Step Setup Wizard (`AntigravitySetupDialog`)

Implemented in `client/src/components/settings/AntigravitySetupDialog.tsx`:

1. **Step 1 — Install Antigravity CLI (`agy`)**:
   - Probes `GET /api/antigravity/status` on mount, on **↻ Re-check**, and automatically on window `focus` (when not running a test).
   - If missing, links to `https://antigravity.google/docs/cli` and offers `~/.gemini/bin/agy install`.
   - If found off `PATH` (`onPath === false`), marks Step 1 done (using the full executable path directly) and offers an optional **Add to PATH** button (`<agyBin> install`).
2. **Step 2 — Sign in with your high-quota Google Account**:
   - Offers **Sign in in Terminal** (`<agyBin> login`) or **Switch in Terminal** (`<agyBin> logout && <agyBin> login`) when already signed in.
   - Offers **Check Quota** (`<agyBin> usage`).
   - When `onPath === false`, `<agyBin>` is shell-quoted with the resolved absolute path.
3. **Step 3 — Verify headless run & enable**:
   - **Run Test Prompt** (`data-testid="agy-run-test-btn"`) calls `POST /api/antigravity/test-run`.
   - On success, displays the `response` and captured `conversationId` and automatically adds `'antigravity'` to `assistant.subagentModels` if not already checked.
   - On failure, displays the error and provides a copyable/runnable manual diagnostic command:
     `<agyBin> -p "Reply with exactly: AGY_OK" --output-format stream-json --dangerously-skip-permissions`.

### Theme Tokens & Conversation UI

- **CSS variables** (`client/src/index.css`):
  - Dark theme (`:root`): `--color-antigravity: #8b9dff`, `--color-antigravity-bg: rgba(139, 157, 255, 0.14)`, `--color-antigravity-border: rgba(139, 157, 255, 0.45)`.
  - Light theme (`:root[data-theme='light']`): `--color-antigravity: #4f46e5`, `--color-antigravity-bg: rgba(79, 70, 229, 0.1)`, `--color-antigravity-border: rgba(79, 70, 229, 0.4)`.
- **Conversation list & Agent Tree** (`client/src/components/right/ConversationTreeList.tsx`, `client/src/components/right/AgentTree.tsx`):
  - `isAntigravityConversation` checks `runtime`, `model`, or `provider === 'antigravity'`; `externalSessionIdOf` extracts `antigravityConversationId`.
  - Rows render with `data-antigravity="true"`, an indigo left border (turning red on `error`/`aborted`), indigo dot, `Antigravity` pill badge, `· <model>` suffix for `gemini-*` models (hiding legacy `'antigravity'`), optional role badge (`RoleAvatar` + title), `running` / `✕ error` / `✕ aborted` badges, and a `GET ID` button (stops propagation so clicking it opens the resume dialog without selecting the row).
  - `AgentTree` renders Antigravity nodes in `--color-antigravity` and maps Antigravity tool names (`replace_file_content`, `multi_replace_file_content`, `write_to_file`, `view_file`, `view_code_item`, `grep_search`, `find_by_name`, `list_dir`, `codebase_search`, `read_url_content`, `search_web`, `run_command`, `manage_task`) to live activity verbs.
- **Coding Assistant** (`client/src/components/right/CodingAssistant.tsx`):
  - `ToolBlock` styles `fork_subagent` calls targeting `antigravity` with indigo accents, an `Antigravity` pill, and a **View →** button.
  - The read-only subagent inspector renders an ancestry breadcrumb with an indigo current-node dot, an `Antigravity CLI` header badge, status indicator, **↻ Sync**, **GET ID**, and collapsible **Pass-down context**.

---

## Test Coverage

| Test Suite | Coverage |
|------------|----------|
| `server/tests/antigravitySubagent.test.ts` | Binary probing (missing, signed-out, signed-in, `~/.gemini/bin/agy` off-`PATH`); capability/prompt no-fork rules & delegation `--settings`/`--sandbox`/stdin piping; end-to-end fork, `GEMINI_API_KEY`/`GOOGLE_API_KEY` stripping, conversation ID persistence, external `transcript.jsonl` sync, and `--conversation` resume; approved Gemini pool selection & `--model` mapping; early-exit `EPIPE` resilience on 256 KB piped prompt; secret redaction & stale `'running'` crash recovery; `transcript_full.jsonl` sync & repair of truncated-preamble records; real `USER_INPUT`/`PLANNER_RESPONSE`/`GENERIC` transcript parsing & wrapper stripping; immediate process kill on `step_type: "subagent"`. |
| `client/src/components/settings/SettingsPage.test.tsx` | Verifies Antigravity option rendering (`data-antigravity-option="true"`), off-`PATH` setup wizard detection, `agy install` / `agy usage` terminal actions, `POST /api/antigravity/test-run`, and auto-enabling `'antigravity'` in `assistant.subagentModels`. |
| `client/src/components/right/ConversationTreeList.test.tsx` | Verifies `ClaudeSessionIdDialog` with `provider="antigravity"` generates `cd '<workspace>' && agy --conversation <id>`, copies the command, and triggers **Open in agy Terminal** with `agy --conversation <id>`. |

Run the Antigravity-related tests:

```sh
npx --workspace=server vitest run tests/antigravitySubagent.test.ts
npx --workspace=client vitest run src/components/right/ConversationTreeList.test.tsx src/components/settings/SettingsPage.test.tsx
```
