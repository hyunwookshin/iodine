# Subagents Architecture & Overview

Iodine lets a parent agent delegate focused work to isolated child subagents across multiple runtimes (`local`, `claude-code`, `antigravity`, and planned `ssh` / `docker`). Each subagent has its own conversation record persisted under `~/.iodine/<md5(workspacePath)>/conversations/<id>.json`, can run inline or in the background, and can be resurrected across follow-up messages and server restarts without consuming an extra quota slot.

## Documentation Map

| Document | Scope |
|----------|-------|
| [antigravity.md](./antigravity.md) | Headless Antigravity CLI (`agy`) runtime, model mapping, stream-json parsing, no-nested-fork guard, transcript sync, and setup wizard. |
| [claude-code.md](./claude-code.md) | Headless Claude Code CLI (`claude -p`) runtime, disallowed tools, session resume, transcript sync, and setup wizard. |
| [file-conflicts.md](./file-conflicts.md) | `FileConflictGuard` ephemeral edit markers, `acknowledge_modified_by`, and advisory marker files for CLI runtimes. |
| [roles.md](./roles.md) | Built-in and custom specialist roles, sophistication-to-model tiering, and read-only enforcement. |

---

## Runtimes & Capabilities

`SubagentRuntimeRegistry` (`server/src/services/subagents/runtimeRegistry.ts`) registers runtimes against `RUNTIME_CAPABILITIES` (`server/src/services/subagents/types.ts`):

| Runtime (`kind`) | Implementation | Edit/Write | Read | Commands | Can Fork (`canFork`) | Plan Updates (`canUpdatePlanTask`) |
|---|---|---|---|---|---|---|
| `local` | `LocalProcessSubagentRuntime` + `subagentWorker.ts` | Yes | Yes | Yes | Yes (if `depth < maxDepth`) | Yes |
| `claude-code` | `ClaudeCodeSubagentRuntime` | Yes | Yes | Yes | No | No |
| `antigravity` | `AntigravitySubagentRuntime` | Yes | Yes | Yes | No | No |
| `ssh` | `PlannedSubagentRuntime` (not yet implemented) | No | Yes | Yes | No | No |
| `docker` | `PlannedSubagentRuntime` (not yet implemented) | Yes | Yes | Yes | No | No |

### Local Child-Process Runtime (`local`)

- `LocalProcessSubagentRuntime` (`server/src/services/subagents/localProcessRuntime.ts`) spawns a Node child process running `subagentWorker.ts` via `child_process.fork` with an IPC channel.
- Active workers are tracked in `activeWorkers`; `exit`, `SIGTERM`, and `SIGINT` hooks call `killAllSubagentWorkers()` (`SIGKILL`). `dispose()` sends `shutdown` and escalates to `SIGKILL` after 500 ms.
- `subagentWorker.ts` supports `anthropic`, `openai`, `google`, and `scripted` (when `IODINE_TEST_MODE=1`) model loops.
- **IPC RPC bridge (`RPC_TOOLS`)**: `fork_subagent`, `wait_subagent`, `message_subagent`, `list_subagents`, `check_cli_quota`, `set_plan_step`, `append_plan_note`, `read_file`, `write_file`, and `edit_file` (plus `__command_capture` for terminal attribution) are forwarded over IPC to `SubagentManager` in the server process so quota, plan updates, file conflict markers, and Diff Mode attribution stay coordinated in one place.
- **Resurrection context**: `formatAssistantTurnWithTools` serializes tool calls and results inside `<tool_history>...</tool_history>` tags (capped at 600 chars per input, 1,500 chars per output, 12,000 chars total per turn) and `hydrateHistoryWithUiTools` backfills older records so resurrected subagents keep tool context even if `message_subagent({ model })` switches providers. `appendUserTurnWithAlternation` inserts `[Previous turn ended before a reply was produced.]` when the previous turn ended on an unanswered user message.

---

## Orchestration Tools & Limits

Tool schemas live in `server/src/services/fileTools.ts`; execution is handled by `SubagentManager` (`server/src/services/subagents/subagentManager.ts`).

| Tool | Behavior |
|------|----------|
| `fork_subagent` | Forks a child (`summary`, `task`, optional `relevant_files`, `context`, `role`, `model`, `runtime`, `wait` defaulting to `true`). Allocates `sub-<uuid>` and increments depth (`parentDepth + 1`). |
| `wait_subagent` | Collects results for parallel (`wait: false`) direct children. Accepts optional `subagent_ids` (defaults to active/uncollected children) and optional `timeout_seconds` (clamped 1–3600) to return finished results while listing the rest as `running`. |
| `message_subagent` | Sends a follow-up to an existing direct child (`parentId === callerId`). Resurrects stopped processes from persisted history without consuming a new subagent quota slot. Concurrent calls on the same child are serialized. Optional `model` override applies only to non-CLI runtimes. |
| `list_subagents` | Returns `{ quota: { used, max, remaining }, subagents }` for the caller's direct children. |
| `check_cli_quota` | Checks remaining subscription quota for enabled CLI runtimes (`provider`: `'all'`, `'antigravity'`, or `'claude-code'`; `force_refresh` bypasses Antigravity's 60s cache without probing Claude Code). |

### Gates & Guardrails

- **Not in Mentor mode**: In Mentor mode the root agent doesn't get `fork_subagent`, `message_subagent` or `check_cli_quota` (`MENTOR_MODE_BLOCKED_TOOLS` in `types.ts`, applied as `allowedTools` in `routes/agent.ts`), and the subagent settings are locked in Settings.
- **Pre-approval required**: Forking and resurrecting stopped subagents require `config.autoApproveAll === true` (**Auto-approve terminal commands in all chats** or **Approve All (this chat)**).
- **Planning mode**: Forking and messaging are blocked while planning mode is active. Entering planning mode fires `onPlanningModeChange`, which calls `abortForPlanningMode()` to immediately stop running subagents while keeping their metadata for later resurrection.
- **Depth & quota**: `maxDepth` (1–5, default 2) caps nesting; `maxSubagents` (1–50, default 10) caps total subagents per root conversation tree. Slots are reserved before async `spawn()` and released if `spawn()` fails.
- **Direct-parent isolation**: Only the direct parent (`record.parentId === callerId`) can wait on or message a subagent.
- **Always-blocked tools (`SUBAGENT_BLOCKED_TOOLS`)**: `open_file`, `invoke_summary`, `switch_project`, `git_commit_compose`, `enter_planning_mode`, `exit_planning_mode`, `draft_plan`, `web_fetch`, and `set_timer`. Direct reads/edits of workspace `plan.md` are also blocked in `executeAgentTool` (`server/src/services/agentTools.ts`).
- **Signed plan updates**: When `canUpdatePlanTask` and delegation level permit `set_plan_step` / `append_plan_note`, `SubagentManager.handleSignedTaskUpdate` tags notes with `[subagent: <summary> (<8-char-id>)]`, records `taskUpdates` on the child record, and emits `plan_updated`.

### Delegation Levels (`0`–`5`)

Configured via `assistant.subagentDelegationLevel` (default `3`, normalized by `normalizeDelegationLevel`):

| Level | Policy (`DELEGATION_POLICIES`) | Tool Restrictions (`computeAllowedSubagentTools`) |
|-------|--------------------------------|---------------------------------------------------|
| `0` | Off — only if unavoidable or explicitly asked | All runtime-permitted tools |
| `1` | Read-only research | Removes `edit_file`, `write_file`, `git_commit`, `git_sync`, `set_plan_step`, `append_plan_note` |
| `2` | Verify & ops (read-only + terminal) | Removes `edit_file`, `write_file`, `git_commit`, `git_sync`, `set_plan_step` (keeps `append_plan_note`) |
| `3` | Plan-guided edits (default) | All runtime-permitted tools |
| `4` | Autonomous tasks | All runtime-permitted tools |
| `5` | Full autonomy | All runtime-permitted tools |

---

## Background Subagents & Parent Wake-Up

Implemented across `server/src/services/subagents/subagentManager.ts`, `server/src/routes/agent.ts`, and `client/src/hooks/useBackgroundSubagents.ts`:

- **Manager lifetime**: `getOrCreateSubagentManager` shares one `SubagentManager` per `(workspacePath, rootConversationId)` across chat turns (`autoDisposeWhenIdle: true`). Subagents started with `wait: false` (or still running when the parent turn ends early via `parentTurnEndedResult`) keep running in the background while holding `holdAgentLock()` so the dev watcher does not restart mid-turn.
- **Run timeout**: Every subagent turn is aborted after `MAX_SUBAGENT_TURN_MS` (60 minutes).
- **SSE event stream**: `GET /api/agent/subagents/events?conversationId=` subscribes to:
  - `subagent_update` — live `ConversationRecord` snapshots
  - `plan_updated` — plan revisions from subagent `set_plan_step` / `append_plan_note`
  - `subagent_finished` — emitted to `notifications: true` listeners when an uncollected root-owned subagent settles while the root turn is inactive.
- **Reliable notice delivery**: Pending notices stay queued on the manager until a `notifications: true` subscriber receives them (flushed after `NOTICE_FLUSH_DELAY_MS` = 250 ms so transient reconnects do not drop notices). `formatSubagentFinishedMessage` injects a wake-up message (`Subagent finished: ... Call wait_subagent with its ID to collect the result.`) into the client conversation. Child subagents (`depth > 0`) are **not** woken after their turn ends and must collect their own parallel children before finishing.
- **Manual stop & deletion**: `POST /api/agent/subagents/stop` calls `stopRunningSubagents()`, aborting running subagents without emitting `subagent_finished`. Deleting a conversation or clearing workspace conversations calls `cancelSubagentsForConversation` / `cancelAllSubagentsForWorkspace` so stopped workers never re-create deleted files.
- **Idle disposal**: Once no root turn, active/spawning subagent, or undelivered notice remains, the manager disposes itself; the next turn rehydrates descendants from disk.

---

## Wake-Up Timers (`set_timer`)

Implemented in `server/src/services/timers.ts`, `server/src/services/agentTools.ts`, and `client/src/hooks/useConversationTimers.ts`:

- **Root-agent only**: `set_timer` is in `SUBAGENT_BLOCKED_TOOLS`, and `blockingSleepSeconds()` only refuses long `sleep` commands (`> MAX_BLOCKING_SLEEP_SECONDS` = 10 s) on the root agent (`!options?.isSubagent`).
- **Validation**: `parseTimerRequest` accepts `seconds` in `5..86400` (24 hours) and a non-empty `note` (truncated to `MAX_TIMER_NOTE_LENGTH` = 500 chars).
- **Execution model**: The server emits a `timer_set` SSE event (`{ id, seconds, note }`); the client persists timers in `localStorage` under `iodine-timers` (7-day stale TTL), renders countdown chips, and injects a `"Timer fired"` user-turn trigger when the conversation is active and not paused (e.g. during a live meeting).
- **Pairing with background subagents**: A root agent can start parallel subagents (`wait: false`), call `set_timer`, and end its turn; when the timer fires, it calls `wait_subagent({ timeout_seconds })` to report intermediate progress while slower subagents continue running.

---

## CLI Quota Checking & Subscription Optimization

Implemented in `server/src/services/subagents/quota.ts`, `server/src/routes/subagentQuota.ts`, and `client/src/components/settings/CliQuotaStatusPanel.tsx`.

### Quota Sources & Caching

- **Antigravity (`checkAntigravityQuota`)**: Runs `agy usage --json` (8s timeout, sanitized env), parses JSON (`parseAgyUsageOutput`, with plain-text fallback), caches in memory for 60s (`AGY_CACHE_TTL_MS`), and evaluates only Gemini windows via `filterAntigravityGeminiWindows` (ignoring 3P Claude/GPT groups when Gemini windows exist).
- **Claude Code (`checkClaudeCodeQuota`)**: Never spawns `claude` on passive checks (`forceProbe: false`). Instead, `ClaudeCodeSubagentRuntime` passively persists `rate_limit_event` / `rate_limit_info` / `rate_limits` and rate-limit error messages to `~/.iodine/claude-code-quota.json` (`recordClaudeCodeRateLimit`, `recordClaudeCodeRateLimitError`). Windows expire at `resetAt` or after `CLAUDE_TELEMETRY_STALE_MS` (6 hours) when `resetAt` is missing/unparseable.
- **Explicit refresh routes**:
  - `GET /api/subagents/quota` — reads Antigravity (60s cache) and Claude Code telemetry (no probe).
  - `POST /api/subagents/quota/refresh` (`{ probeClaudeCode?: boolean }`) — forces a fresh `agy usage --json` check, and runs `probeClaudeCodeQuotaLive` (`claude -p --output-format stream-json --verbose --no-session-persistence --max-turns 1 --tools ""`) **only** when `probeClaudeCode === true` (Settings **Probe Claude Code Quota** button).

### Risk Classification (`classifyQuotaRisk`)

| Risk | Condition |
|------|-----------|
| `exhausted` | Window status is `rejected` / `exhausted` / `rate_limited` / `blocked`, or `minRemainingPercent <= 5` |
| `low` | Window status is `allowed_warning` / `warning` / `low`, or `minRemainingPercent <= 25` |
| `moderate` | `minRemainingPercent <= 50` |
| `healthy` | `minRemainingPercent > 50` or status is `allowed` / `ok` / `healthy` |
| `unknown` | No active windows available |

### Optimization Policy (`assistant.optimizeSubscriptionUsage`)

When `optimizeSubscriptionUsage` is enabled and at least one CLI runtime (`antigravity` or `claude-code`) is in `allowedModels`, `buildParentSubagentGuidance` instructs the parent agent to:
1. Call `check_cli_quota` before delegating or resuming a CLI subagent.
2. Prefer healthy/moderate subscription-backed CLI runtimes first when the subtask fits CLI constraints (no nested forking, plan updates, or Iodine edit snapshots/Revert).
3. Pad or overflow to `local` API-billed subagents when quota is `exhausted`, `low`, `moderate` on a heavy task, or `unknown` on heavy work.
4. Stop and confirm with the user before spawning or resuming a CLI subagent if the user explicitly requested `claude-code` or `antigravity` while its quota is low, risky, exhausted, or uncertain.

---

## Live Agent Tree & Attribution

- **Live Agent Tree (`client/src/components/right/AgentTree.tsx`)**: Renders the root agent and its subagent hierarchy (via the Chat | Agents toggle), coloring nodes by runtime (`--color-claude-code`, `--color-antigravity`, `#4ec9b0` for local), showing `RoleAvatar` when a role is set, deriving present/past activity verbs from the latest tool/text/thought block (`agentActivityVerb`), and hiding the spinner as stale after 30s (`useStale`).
- **Diff Mode Line Attribution (`server/src/services/attribution/observe.ts`)**: Local file tools pass `AttributionWriterContext` into `executeTool`, terminal commands wrap execution in `beginCommandCapture`/`endCommandCapture` (including worker IPC `__command_capture`), and external CLI write tool events call `onCliToolCall`/`onCliToolResult` so uncommitted edits in Diff Mode are attributed to the specific subagent, role, and runtime.

---

## Tests

| Suite | Coverage |
|-------|----------|
| `server/tests/subagents.test.ts` | Model resolution, blocked tools, depth/count/approval gates, parallel `wait_subagent`, signed plan updates, OS child process IPC, delete/clear cancellation, resurrection & `<tool_history>` hydration, planning-mode abort, delegation levels 0–5. |
| `server/tests/backgroundSubagents.test.ts` | Background survival after parent turn end, notice buffering & one-time delivery, uncollected vs collected children, inline-wait early return, `wait_subagent` `timeout_seconds`, manual stop without wake-up, 60-min timeout, `agent.lock` refcounting. |
| `server/tests/subagentQuota.test.ts` | `agy usage --json` & plain-text parsing, Gemini-only window filtering, `stream-json` `rate_limit_event` / `unifiedWindows` parsing, expiry & live probe, `check_cli_quota` tool & `optimizeSubscriptionUsage` guidance. |
| `server/tests/timers.test.ts` | `blockingSleepSeconds` command parsing, `parseTimerRequest` validation, duration formatting. |
| `server/tests/e2e/agentFlows.test.ts` | End-to-end scripted-model flows across routes, subagent orchestration, conflict guards, and revert. |
| `client/src/hooks/useBackgroundSubagents.test.ts`, `client/src/components/right/AgentTree.test.tsx`, `client/src/components/settings/SettingsPage.test.tsx` | Client SSE event handling, Agent Tree verbs/labels/stale state, and Settings UI (including `CliQuotaStatusPanel`). |

Run the server subagent and timer tests:

```sh
npx --workspace=server vitest run tests/subagents.test.ts tests/backgroundSubagents.test.ts tests/subagentQuota.test.ts tests/timers.test.ts
```
