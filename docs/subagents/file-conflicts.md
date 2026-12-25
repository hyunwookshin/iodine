# Concurrent File Edits

When the parent and its subagents run at the same time, two of them can edit the same file and one silently overwrites or misreads the other's work. `FileConflictGuard` (`server/src/services/subagents/fileConflictGuard.ts`) makes that visible.

## How it works

- A successful `write_file` or `edit_file` leaves a **marker** on the file: the agent's name, its current instruction and the tool used.
- While that agent is still mid-turn, any **other** agent's `read_file`, `write_file` or `edit_file` on the file fails with an error naming the agent and its instruction.
- The caller retries with `acknowledge_modified_by: "<agent name>"`. The acknowledgement is per call and must name the **last** modifier. If a third agent edits the file between the failed call and the retry, the retry fails again and names the third agent.
- When an agent's turn ends (completes, errors, aborts or is cancelled), only the markers it still owns are cleared.
- Calls on the same file are serialized by a per-file lock, so the check and the write can't interleave.

There is one guard per `SubagentManager`, which lives across parent chat turns for a root conversation (via `getOrCreateSubagentManager`) until no parent turn, running background subagent, or undelivered notice remains. Paths are compared after `path.resolve`, so a different capitalisation on a case-insensitive disk or a symlinked path is treated as a different file.

## Parent markers

The parent's turn lasts the whole request, so its markers would otherwise block every subagent until the request ends. Instead a parent marker blocks only agents whose turn **was already running** when the parent made the edit, since they may hold a stale copy. A subagent forked or messaged after the edit was started by the parent and already sees the edited file. Subagent markers block every other agent, including ones started later.

## Which runtimes are blocked

| Runtime | Guarded? | How |
|---------|----------|-----|
| Parent agent | Yes | `onToolIntercept` in `routes/agent.ts` (skipped in planning mode and for the workspace `plan.md` file via `shouldGuardParentFileCall`). |
| Local subagents | Yes | `read_file` / `write_file` / `edit_file` are in the worker's `RPC_TOOLS`, so every child process goes through the single guard in the server process. |
| Claude Code, Antigravity | **Advisory only** | See below. |

### Claude Code and Antigravity

These CLIs read and write files with their own tools (`Read`, `Edit`, `Write`, `replace_file_content`, …), not Iodine's, so the guard **cannot block them**. The rule works one way only:

- **Their edits are recorded.** `SubagentManager` watches their live `tool_call` events and records a marker for any write/edit tool with a file path (`EXTERNAL_CLI_WRITE_TOOL_NAMES`). Local agents and the parent are then blocked as usual. The marker is recorded when the tool is *requested*, so a denied or failed edit still leaves one until the turn ends.
- **Other agents' edits are shown to them, not enforced.** Each CLI subagent gets a JSON file at `~/.iodine/<workspace-md5>/file-markers/<subagentId>.json` that lists exactly the markers that would block it (`FileConflictGuard.markersBlocking`). The file is rewritten on every turn or marker change. Its prompt tells it to read the file before every edit or write (and before relying on a file read earlier), keep the listed agents' changes, and stop and tell the parent if its change would conflict. Whether it does so is up to the model.
- The files are removed when the manager is disposed.

```json
{
  "markers": [
    {
      "path": "src/auth.ts",
      "absolutePath": "/repo/src/auth.ts",
      "agentName": "Parent agent",
      "instruction": "Add token refresh retry logic",
      "modifiedAt": "2026-12-24T19:38:40.000Z"
    }
  ]
}
```

## Not covered

- Edits made through `run_terminal_command` (`sed -i`, `>`, scripts) and reads via `search_files` or the terminal.
- Agents in other conversations or browser tabs: each manager has its own guard.
