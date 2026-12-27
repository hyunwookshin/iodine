# Source Control Integration

Iodine provides live Git integration through a **Source Control panel**, **file tree status indicators**, **inline editor diff decorations**, and a workspace-wide **Diff Mode** with per-line **attribution** of who wrote each change. Agent file edits can also be reverted from their tool blocks using **edit snapshots**. The panel also includes branch switching, remote push/pull and tag fetching, stash-before-switch, commit history, and commit-diff inspection. Git commands run from the open workspace, but operate on its containing repository (including changes outside a workspace that is only a subdirectory of that repository).

---

## Source Control Panel

The left sidebar's Source Control view provides a full commit workflow: browse staged and unstaged changes, stage or unstage individual files, discard changes, and commit — all without leaving the IDE.

### Layout

```
┌──────────────────────────────────────────┐
│ SOURCE CONTROL              ⊕ main       │  ← header with branch name
├──────────────────────────────────────────┤
│ Message (Ctrl+Enter to commit)           │  ← commit textarea
│                                          │
│ [Commit]  [Stage All]                    │  ← Commit disabled until staged + message
├──────────────────────────────────────────┤
│ ▾ STAGED CHANGES (2)                     │  ← collapsible, count in parens
│   foo.ts              src/components  M  │  ← hover reveals action icons
│   bar.ts                             A  │
├──────────────────────────────────────────┤
│ ▾ CHANGES (3)                            │
│   baz.ts              src/utils      M  │
│   newfile.ts                         U  │  ← U = untracked
└──────────────────────────────────────────┘
```

Hovering a file row replaces the status badge with two icon buttons:

| Button | Staged section | Changes section |
|--------|---------------|-----------------|
| `↺` | Discard staged version (runs `git restore --staged` then `git restore`) | Discard working tree changes (or delete untracked file) |
| `−` / `+` | Unstage (`git restore --staged`) | Stage (`git add`) |

Discarding always shows a confirmation dialog. For untracked files the dialog warns that the file will be deleted.

### Status Badge Colors

| Code | Label | Color | Meaning |
|------|-------|-------|---------|
| `M` | M | Amber `#e9b44c` | Modified |
| `A` | A | Green `#73c991` | Added (new tracked file) |
| `D` | D | Red `#f44747` | Deleted |
| `R` | R | Blue `#569cd6` | Renamed |
| `??` | U | Green `#73c991` | Untracked |

### How It Works

**Server: `GET /api/git/changes`** (`server/src/routes/files.ts`)

1. Resolves `repoRoot` via `git rev-parse --show-toplevel`.
2. Gets the current branch via `git rev-parse --abbrev-ref HEAD`.
3. Runs `git status --porcelain` and splits lines into `staged` (non-space `X`) and `unstaged` (non-space `Y`). Untracked (`??`) lines go into `unstaged`.
4. Returns absolute paths, repo-relative paths, and single-character status codes.

```json
{
  "branch": "main",
  "staged":   [{ "path": "/abs/…/foo.ts", "relPath": "src/foo.ts", "status": "M" }],
  "unstaged": [{ "path": "/abs/…/bar.ts", "relPath": "src/bar.ts", "status": "??" }]
}
```

**Server: Source Control endpoints** (`server/src/routes/files.ts`)

The routes run Git with the workspace as `cwd`; path-taking write routes resolve paths against the repository root and reject paths that escape the repo (including via symlinked parent folders). Git is invoked with argument arrays rather than a shell. These app routes do not show an approval prompt; the panel itself asks for confirmation before discarding. A workspace inside a larger repo displays and mutates the larger repo's changes.

| Method | Path | Effect |
|--------|------|--------|
| `GET` | `/api/git/changes` | Current branch plus staged and unstaged path lists/status letters. |
| `POST` | `/api/git/stage` `{ relPath }` | `git add -- <path>`; stages one path. |
| `POST` | `/api/git/unstage` `{ relPath }` | `git restore --staged -- <path>`; removes one path from the index. |
| `POST` | `/api/git/stage-all` | `git add -A`; stages all repository changes, not just the visible workspace subfolder. |
| `POST` | `/api/git/discard` `{ relPath, isUntracked }` | Tracked: `git restore -- <path>` restores from the index (staged content is retained). Untracked: recursively deletes the entry; the repository root is refused. |
| `POST` | `/api/git/commit` `{ message }` | `git commit -m <message>`; commits staged changes only. |
| `POST` | `/api/git/pull` | `git pull --rebase`; refuses tracked staged or unstaged changes. Untracked files do not block it. |
| `POST` | `/api/git/push` | `git push --set-upstream origin HEAD`. |
| `POST` | `/api/git/fetch-tags` | `git fetch --tags`; allowed with local changes. |
| `POST` | `/api/git/stash` | `git stash`; does not include untracked files. There is no panel pop/apply action. |
| `POST` | `/api/git/checkout` `{ branch, detach? }` | `git switch [--detach] -- <branch-or-commit>`; rejects names beginning with `-`. |
| `GET` | `/api/git/branches`, `/api/git/log` | Local/remote branch metadata and up to 80 commits across refs. |
| `GET` | `/api/git/commit-diff?hash=…` | Commit metadata and patch for the history viewer. |
| `GET` | `/api/git/ref-url?ref=…` | Produces a GitHub branch/tag URL when `origin` is a recognized GitHub URL; otherwise returns null. |
| `GET` | `/api/git/remote-url` | `origin`'s URL plus its GitHub web URL, or nulls. |
| `GET` | `/api/git/working-diff` | Every uncommitted change against HEAD, with line attribution, for Diff Mode (see below). |

`/api/git/changes` returns empty lists and a blank branch when there is no open workspace or Git lookup fails. Errors from mutation routes are HTTP errors. Pull's UI prevents starting when it sees any staged or unstaged change; the server independently rejects tracked changes and responds with `status: "unstaged_changes"` (including staged changes).

**Client: `useSourceControl` hook** (`client/src/hooks/useSourceControl.ts`)

Polls `/api/git/changes`, `/api/git/log`, and `/api/git/branches` together every 3 seconds and on `window focus`, through the shared `usePolling` hook (`client/src/hooks/usePolling.ts`), which never overlaps runs and discards results that arrive after the workspace changed. It supplies the commit composer, mutations, branch switching, history, push/pull state, and confirmation dialog to the panel. The `loaded` flag distinguishes "not yet fetched" from "no branch" (not a git repo), preventing a flash of the "Not a git repository" message on first load.

Stage, unstage, stage-all, discard, and commit refresh the panel after the request; their hook currently swallows mutation errors. Commits require at least one staged path and a nonblank message; click **Commit** or press Ctrl+Enter/Cmd+Enter in the message box. The composer clears after a successful request.

**Client: `SourceControlPanel`** (`client/src/components/sidebar/SourceControlPanel.tsx`)

Receives `workspacePath` and `activeFilePath` from `Sidebar`. Renders the commit area and two `ChangeSection` sub-components. File rows use per-row `hovered` state (via `onMouseEnter`/`onMouseLeave`) to toggle between the status badge and action buttons. The row matching the active file is highlighted (accent left bar) and scrolled into view. While the user steps through modified files in Diff Mode, `WorkbenchLayout` opens this view and passes the stepped-to file (`focusedDiffPath`) as the active path, so deleted files, which have no tab, are highlighted too; clicking a tab or a file-tree entry clears it.

### Branches, remotes, and history

The panel's header shows the current branch and offers **Pull (rebase)**, **Fetch tags**, and **Push**. Pull is disabled in the UI while any staged or unstaged changes are listed; fetch-tags remains available. Push targets `origin` and the current `HEAD`, establishing/updating its upstream. Pull runs `git pull --rebase` and does not autostash. Both operations display a transient status icon; errors are available in the button tooltip.

The local-branch list is expanded by default; choosing another branch switches to it. The remote-branch list is collapsed by default; choosing a remote branch switches to the corresponding local name (Git may create a tracking branch). When the panel sees staged or unstaged changes, branch switching first asks whether to stash and switch or cancel. `git stash` does not include untracked files, and the panel has no stash-pop workflow. The history list shows up to 80 commits; selecting a non-HEAD commit opens its diff, while its checkout action asks before entering detached HEAD. A commit diff can be sent to the Assistant as context with **Ask Assistant**.

The history viewer also has a direct **Checkout** action. Unlike the history-row checkout flow, that action currently bypasses the panel's stash and detached-HEAD confirmation dialogs; ensure the workspace is safe before using it.

### Assistant commit tools

`git_commit_compose { message }` sends an event to the client; the panel opens and places the proposed text in its message box. It does **not** run Git. Review the text and explicitly click **Commit** (or use Ctrl/Cmd+Enter); the panel endpoint commits staged content only.

`git_commit { message, files?, stage_all? }` is a separate assistant tool that **creates a commit immediately without requiring approval**. With only `message`, it checks whether anything is staged: if the index is empty, it runs `git add -A` and commits all changes (including untracked files); if staged changes exist, it commits only those. `stage_all: true` explicitly stages everything; `stage_all: false` means commit only staged content. `files` stages the listed workspace paths and then commits; `files` and `stage_all: true` cannot be combined. The tool validates listed paths against the workspace, but may run configured Git commit hooks. The system prompt distinguishes drafting via `git_commit_compose` from direct commits via `git_commit`; the panel's review step is not a universal assistant-commit safeguard.

`git_sync { remote?, branch? }` pulls with rebase when possible and then pushes. Defaults are `origin` and the current branch. On a clean working tree, it runs without a command-approval prompt. When tracked changes are staged or unstaged, it asks once before running and uses `--autostash`; untracked files are excluded from its dirty check. It rejects detached HEAD unless a branch is supplied, and if a remote branch does not yet exist it skips the pull before pushing. This differs from the panel's Pull and Push buttons, which are separate operations and do not use `git_sync`.

Assistant git tools are not the same as user panel operations: planning mode blocks them, and subagent permissions may also restrict them. The HTTP endpoints listed above do not request approval themselves.

---

## File Tree Status Indicators

Files in the explorer are styled to reflect their git index and working tree state.

| State | Appearance | Meaning |
|---|---|---|
| Modified, not staged | **Bold** | Working tree has changes not yet `git add`-ed |
| Staged | Underlined | File is in the index (`git add`-ed) |
| Staged + further modified | **Bold + underlined** | Staged, but additional working tree changes on top |
| Clean | Normal | No changes relative to HEAD |

Untracked (`??`) files are reported as `unstaged` and receive the same bold styling. `FileExplorer` also aggregates a changed descendant's state to its parent directories, combining staged and unstaged descendants as `both`.

### How It Works

**Server: `GET /api/git/status`** (`server/src/routes/files.ts`)

1. Runs `git rev-parse --show-toplevel` to find the true repo root (handles workspaces that are subdirectories of a larger repo).
2. Runs `git status --porcelain` for compact machine-readable output.
3. Parses each line — column 1 (`X`) is the index state, column 2 (`Y`) is the working tree state. A non-space, non-`?` character means that side has changes. Rename lines use the destination path.
4. Returns absolute paths mapped to `'staged'`, `'unstaged'`, or `'both'`. Returns `{ status: {} }` if the workspace is not a git repo.

```json
{
  "status": {
    "/abs/path/to/file.ts": "unstaged",
    "/abs/path/to/other.ts": "staged",
    "/abs/path/to/third.ts": "both"
  }
}
```

**Client: `useGitStatus` hook** (`client/src/hooks/useGitStatus.ts`)

Polls `GET /api/git/status` every 3 seconds and on `window focus` via `usePolling`. Returns a `Record<string, GitFileStatus>` keyed by absolute path. Resets to `{}` when no workspace is open.

**Client: rendering** (`FileTreeNode.tsx`)

`gitStatus` is threaded from `FileExplorer` → `FileTreeNode` and recursively to all children. Each node looks up its path in the map and applies inline styles:

| Value | `fontWeight` | `textDecoration` |
|---|---|---|
| `'unstaged'` | `bold` | — |
| `'staged'` | — | `underline` |
| `'both'` | `bold` | `underline` |

---

## Inline Editor Diff Decorations

When a file is open in the Monaco editor, changed lines are decorated in real time based on `git diff HEAD`.

### Visual Key

| Decoration | Gutter | Line background | Meaning |
|---|---|---|---|
| Added | Green bar (`#2ea043`) | Green tint | Lines exist in the working tree but not in HEAD |
| Modified | Yellow bar (`#e9b44c`) | Yellow tint | Lines exist in both, with different content |
| Deleted | Red `▸` glyph | — | Lines were removed; the glyph marks where they used to be |

Clicking **any** marker opens the diff dialog (see below). All three types also appear as colored marks in the scrollbar **overview ruler**.

### The Hunk Model

A change is represented as a **hunk**, not as per-line flags:

```ts
type DiffHunk = {
  startLine: number;        // 1-based, in the working copy
  lineCount: number;        // 0 for a pure deletion
  originalLines: string[];  // [] for a pure addition
  type: 'added' | 'modified' | 'deleted';
};
```

Read it as *"the working-copy range `[startLine, startLine + lineCount)` replaces `originalLines`."* The `type` is derived from which side is empty.

This matters because the two sides of a hunk **need not be the same length**. An earlier design bucketed changes per line — pairing the first `min(m, p)` lines of a mixed block as "modified" and spilling the remainder into separate "added"/"deleted" entries. That cannot represent an unbalanced edit: collapsing two lines into one produced a `modified` entry *and* a `deleted` entry anchored to the same line, which meant two competing gutter glyphs on one line, a preview that showed only half the change, and two reverts that each restored only part of it. Keeping both sides of a hunk together makes one marker, one preview and one revert describe the whole change.

### Diff Dialog

Clicking any gutter marker opens `client/src/components/editor/DiffHunkDialog.tsx`:

- Two stacked blocks — a red "before" block rendering `originalLines`, and a green "after" block rendering the hunk's current text (snapshotted from the Monaco model at click time). A pure addition has an empty before-block; a pure deletion has an empty after-block.
- When the two sides have the **same** line count, each row is word-diffed with `diffWordsWithSpace` from the [`diff`](https://www.npmjs.com/package/diff) package (for reasonably sized text; word diff is skipped above 2,000 combined characters), so only the changed words are tinted. When the counts differ there is no meaningful per-line pairing, so each side renders plainly and the block tint alone carries the meaning.
- **Revert** replaces the hunk's whole range with `originalLines` in a single `executeEdits` call, so the change is restored atomically and stays on the undo stack. **Cancel**, the backdrop, or **Escape** close without changing anything.
- The snapshot is taken once, when the dialog opens. If the buffer no longer matches it by the time Revert is clicked (further edits, or a diff refresh that made the hunk stale), Revert is a no-op and the dialog just closes — it never overwrites newer edits.

### How It Works

**Server: `GET /api/git/diff?path=`** (`server/src/routes/files.ts`)

Runs `git diff HEAD -- <file>` via `execFile` (no shell injection risk). The response is parsed by `parseDiff()`:

- Each hunk header (`@@`) sets the current new-file line counter and marks the parser as inside a hunk. Everything before the first `@@` is header noise and is skipped on that flag — matching on `--- `/`+++ ` prefixes instead would misread a removed line whose own content starts with `--`.
- Each contiguous block of `−`/`+` lines becomes **one** hunk:
  - Only `+` lines → `type: 'added'`, `originalLines: []`
  - Only `−` lines → `type: 'deleted'`, `lineCount: 0`, anchored to the line the removed text followed (`0` at the top of the file)
  - Mixed `−` and `+` → `type: 'modified'`, carrying **all** removed lines and **all** added lines, whatever their counts

```json
{
  "hunks": [
    { "startLine": 5,  "lineCount": 2, "originalLines": [],                    "type": "added" },
    { "startLine": 12, "lineCount": 1, "originalLines": ["old a", "old b"],    "type": "modified" },
    { "startLine": 8,  "lineCount": 0, "originalLines": ["removed line"],      "type": "deleted" }
  ]
}
```

Returns `{ hunks: [] }` if the file is untracked, clean, or git is unavailable. The editor no longer polls this route (see `POST` below); Live Meeting's `open_file` uses it to jump to the main change.

**Server: `POST /api/git/diff`**

Diffs in-memory editor content against HEAD without requiring a save. This is the route behind the editor decorations, so unsaved edits are decorated too. Fetches the committed blob with `git show HEAD:./<relPath>`, writes both sides to temp files, and runs `git diff --no-index`. The `./` prefix is load-bearing: `HEAD:<path>` resolves against the **repo root**, whereas `HEAD:./<path>` resolves against `cwd` — which is what makes this work when the open workspace is a subdirectory of the repo rather than its root.

**Client: `useFileDiff` hook** (`client/src/hooks/useFileDiff.ts`)

POSTs the active file's path and current editor content to `/api/git/diff` (`fetchFileDiffWithContent`). Polls every 3 seconds and on `window focus` via `usePolling`, and exposes `refreshDiff()` for an immediate re-check after an in-editor revert. Returns `{ diff: DiffData | null, refreshDiff }`. `EditorArea` passes `null` (no diff) for images, URL tabs, external files, the Settings tab, and plans.

**Client: `MonacoEditor`** (`client/src/components/editor/MonacoEditor.tsx`)

Decorations are applied via the Monaco `deltaDecorations` API after the editor mounts. Key implementation details:

- `onMount` captures the editor and monaco instances in refs and fires a state flag (`mounted`) to trigger the decoration effect.
- A `diffDataRef` ref keeps the glyph-click handler pointing at the latest diff data without re-subscribing. The handler only ever *sets* dialog state — it is registered once at mount, so reading that state inside it would capture a stale closure.
- `markerRange(hunk)` gives the gutter line(s) a hunk owns: its working-copy range, or — for a deletion, which owns no lines — the single line it was anchored to. One hunk yields exactly one decoration, so glyphs can never compete for the same line.
- Glyph clicks are detected via `editor.onMouseDown` checking `MouseTargetType.GUTTER_GLYPH_MARGIN`, then matched to a hunk through `markerRange`.
- The hunk's current text is snapshotted with `readCurrentLines()` at click time and passed to `DiffHunkDialog` alongside the hunk itself.
- `revertHunk()` is the single revert path for all three types: re-insert for a deletion, remove-with-newline for an addition, replace-range otherwise.

**CSS** (`client/src/index.css`)

`.git-added-glyph`, `.git-modified-glyph`, `.git-deleted-glyph` — gutter bar/icon styles. `.git-added-line`, `.git-modified-line` — 12% opacity background tints.

---

## Diff Mode and Line Attribution

**Settings → Editor → View mode** (`editor.viewMode`) switches between File Mode and Diff Mode. In Diff Mode, a workspace file with uncommitted changes opens in the **Changes view** (`client/src/components/editor/ChangesView.tsx`): every changed file against HEAD in one scrollable, read-only view, hunks only, each file collapsible. Clicking a line opens that file at that line in File Mode until **Back to changes**. An unchanged file first shows a "No changes made to this file" notice with **Continue**. The breadcrumb ← / → arrows step through modified files instead of tab history, show `n/N`, and highlight the file's row in the Source Control panel.

**Server: `GET /api/git/working-diff`** (`server/src/services/workingDiff.ts`)

Runs `git diff HEAD --relative -M -U3` (workspace-relative paths, renames detected) and adds new untracked, non-ignored files as all-added hunks. Before the first commit everything counts as new. Binary files are marked, and responses are capped at 20,000 diff lines (`truncated: true`). Returns `{ repo: false, files: [] }` outside a repository.

Each added line carries `writer` (and `over`, earlier writers of that line) and each deleted line the writer that removed it; `writers` maps those ids to labels. Lines written by something Iodine did not observe are `external`. Attribution is best-effort: a store failure returns the diff without it.

**Attribution store** (`server/src/services/attribution/`)

| File | Role |
|------|------|
| `store.ts` | `AttributionStore`, one per workspace, under `~/.iodine/<workspace-md5>/attribution/`: `records/<sha1(path)>.json` (one writer per current line, plus tombstones for removed lines), `index.json` (tracked files and the HEAD commit), and `edits.jsonl` (one event per write: tool, agent label, conversation, role, runtime). `recordWrite` updates a record under the per-file lock (`services/fileLocks.ts`). Files over 1 MB, binary files, and paths blocked by `.NO_AGENT_ACCESS` are not tracked. |
| `apply.ts` | Pure line-level diffing of before/after content into a record. |
| `observe.ts` | Capture for writes that do not go through `executeTool`: Claude Code / Antigravity write tools (`onCliToolCall` / `onCliToolResult`, dropped after 60 s without a result) and capture windows around `run_terminal_command` (`beginCommandCapture` / `endCommandCapture`) that credit every non-ignored file changed during the command. Long-running commands are not captured. Overlapping windows on one file mark it `ambiguous`. `onWorkspaceFileChanged`, fed by the `/api/files/watch` watcher, also reconciles when `.git/HEAD` or `.git/refs/*` changes. |

Writers are recorded at these points:

| Writer | Where |
|--------|-------|
| Agent `write_file` / `edit_file` (root and local subagents) | `executeTool` in `services/fileTools.ts` |
| Agent `run_terminal_command` | `executeAgentTool` in `services/agentTools.ts`; subagents via the `__command_capture` RPC in `subagentManager.ts` |
| Claude Code / Antigravity write tools | `subagentManager.ts` stream handler → `observe.ts` |
| User save (`PUT /api/files/content`) and Revert | `writerId: 'user'` (“You”) in `routes/files.ts` and `editSnapshots.ts` |

When HEAD moves (commit, checkout, pull, rebase), `reconcileHeadMove` drops records for files that now match HEAD and resets committed lines to `base`, keeping attribution on what is still uncommitted. `edits.jsonl` is compacted to events still referenced or younger than 7 days.

**Client:** each hunk header shows writer chips (`Label ×count`; dotted underline when ambiguous). A chip for an agent tool call dispatches `iodine:reveal-tool-call`; `RightPanel` switches to the Conversation tab and `CodingAssistant` opens the right chat or subagent transcript and highlights the tool block.

---

## Reverting Agent Edits (Edit Snapshots)

`server/src/services/editSnapshots.ts`. Before every agent `write_file` / `edit_file`, `saveSnapshot` writes `~/.iodine/<workspace-md5>/edits/<toolCallId>.json` with the previous content, whether the file existed, and a hash of the content about to be written. Files over 1 MB are not snapshotted, and a read error other than `ENOENT` skips the snapshot so revert can never delete an existing file.

`POST /api/agent/revert { toolCallId, force? }` (`server/src/routes/agent.ts`) calls `revertEdit`, which runs under the file lock and refuses a snapshot path outside the workspace:

| Result | When | HTTP |
|--------|------|------|
| `reverted` | File restored to its previous content | 200 |
| `deleted` | The agent created the file, so revert deletes it | 200 |
| `stale` | The file changed since the edit; the UI offers **Revert anyway** (`force: true`) | 200 |
| `not-found` | No snapshot (already reverted, too large, or not a write tool) | 404 |

A snapshot is consumed on success, so revert is one-shot. The revert is recorded in attribution as a user write. Files touched by `run_terminal_command` are not snapshotted. The **Revert** button is `client/src/components/right/RevertButton.tsx`.

---

## Polling Summary

All four features share the `usePolling` refresh strategy:

| Trigger | SCM panel | Status indicators | Diff decorations | Diff Mode |
|---|---|---|---|---|
| Interval | Every 3 s | Every 3 s | Every 3 s | Every 4 s, only while Diff Mode is on |
| Window focus | Yes | Yes | Yes | Yes |
| Workspace change | Yes (hook re-runs) | Yes (hook re-runs) | Yes (file path changes) | Yes |
| File switch | — | — | Yes (hook re-runs on new path) | — |

---

## Extending

### Add more file tree states (e.g. untracked files)

1. Extend `GitFileStatus` in `client/src/api/files.ts` and `client/src/hooks/useGitStatus.ts`.
2. Update the porcelain parser in `server/src/routes/files.ts` (`/git/status` route, detect `??` lines).
3. Add a style branch in `FileTreeNode.tsx`.

### Add more diff decoration types (e.g. conflict markers)

1. Extend `DiffHunk['type']` in `server/src/routes/files.ts` and `client/src/api/files.ts` (keep the two in sync — there is no shared types package).
2. Update `parseDiff()` on the server to emit the new type.
3. Add a branch in the decoration `useEffect` inside `MonacoEditor.tsx`, and in `markerRange()` if the new type does not occupy a plain working-copy line range.
4. Handle it in `revertHunk()` and in `DiffHunkDialog`'s `title()`.
5. Add CSS classes in `index.css`.

### Add more SCM actions (e.g. push, pull, stash)

1. Add a new endpoint in `server/src/routes/files.ts` using `execFileAsync('git', [...])`.
2. Add a typed wrapper in `client/src/api/files.ts`.
3. Expose the action from `useSourceControl` and wire it to a button in `SourceControlPanel.tsx`.
