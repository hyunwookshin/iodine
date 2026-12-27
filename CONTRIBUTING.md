# Contributing to Iodine

Iodine — AI Codebase Harness & Mentor — is built to be forked and extended. This guide covers the project structure, common extension points, local development, AI features, and API reference.

## Project Structure

```
iodine/
├── package.json              # Root: npm workspaces + concurrently dev script
├── tsconfig.base.json        # Shared TypeScript config
├── .env.example              # Supported environment variables and API keys
├── bin/iodine.js             # `iodine` CLI entry point for the published npm package
├── scripts/postinstall.mjs   # Restores the +x bit on node-pty's macOS spawn-helper
├── .github/workflows/        # Client CI, server CI, and npm publish on `v*` tags
│
├── client/                   # React + TypeScript frontend (Vite) — http://localhost:5173
│   ├── tests/                # Cross-component client tests (most tests sit next to their source)
│   └── src/
│       ├── App.tsx           # Renders WorkbenchLayout
│       ├── providers.ts      # AI provider + model definitions
│       ├── types/            # Shared types: FileNode, OpenFile, UIMessage, etc.
│       ├── api/              # Typed fetch wrappers for server endpoints
│       ├── hooks/            # Workspace, Git, terminal, and assistant state
│       ├── services/         # Client-side feature services
│       ├── utils/            # Shared frontend utilities
│       ├── settings/         # Settings schema, storage backend, and React context
│       └── components/
│           ├── layout/       # WorkbenchLayout, MenuBar, ActivityBar, Sidebar, EditorArea, RightPanel
│           ├── sidebar/      # File explorer and source-control views
│           ├── editor/       # Tabs, Monaco editor, previews, and welcome UI
│           ├── settings/     # Settings editor tab (SettingsPage, SettingRow)
│           ├── bottom/       # Bottom tray and terminal sessions
│           └── right/        # CodingAssistant, BuildAssistant, SystemView
│
├── server/                   # Express + WebSocket backend — http://localhost:3001
│   ├── watch-dev.mjs         # Dev watcher; defers restarts while an agent turn holds the lock
│   ├── scripts/              # syncModelCatalog.ts (`npm run sync-models`)
│   ├── tests/                # Vitest suites, e2e/agentFlows.test.ts, setup/isolateHome.ts
│   └── src/
│       ├── app.ts            # Express app and route registration
│       ├── index.ts          # HTTP/WebSocket server startup
│       ├── meeting.ts        # Gemini Live WebSocket relay (/meeting/relay)
│       ├── state.ts          # Persisted workspace state
│       ├── terminal.ts       # node-pty terminal sessions
│       ├── models/           # Optional Python (FastAPI) model router on :8000, used only by OpenAI's `dynamic` model
│       ├── prompts/          # System and specialized AI prompts
│       ├── routes/           # Workspace, Git, agent, conversation, terminal, and media endpoints
│       └── services/         # AI provider adapters, agent tools, Git tools, attribution, and server services
│
├── docs/subagents/           # Claude Code / Antigravity runtimes, roles, file-conflict markers
├── images/                   # Logo, screenshots, and demo video
├── README.md                 # Product overview and getting started guide
├── CONTRIBUTING.md           # This document
├── SOURCE_CONTROL.md         # Git integration reference
├── DEBUGGING.md              # Debugging notes and known failure modes
├── CLAUDE.md                 # AI coding guidance for this repository
└── LICENSE                   # Project license
```

## Local Development

### Prerequisites

- Node.js 18+ (`engines` in `package.json`; CI runs Node 22)
- npm 9+
- At least one AI provider API key — Anthropic, OpenAI, or Google

### Install and run

```bash
npm install
cp .env.example .env   # add at least one API key
npm run dev
```

`.env` is read from the project root at server startup and is gitignored. Anything already set in your shell wins over the file.

The client runs at `http://localhost:5173`; the server runs at `http://localhost:3001`.

### Useful commands

```bash
npm test                                 # client tests, then server tests (includes e2e)
npm run build                            # server tsc, then client tsc + vite build
npm run typecheck                        # tsc --noEmit in both workspaces
npm run test --workspace=client          # one workspace only
npm run test:e2e --workspace=server      # server end-to-end flows only
npm run sync-models --workspace=server   # regenerate the server model catalog
```

`npm run dev` starts the server through `server/watch-dev.mjs` rather than `tsx watch`: a restart triggered by a server source edit waits while a chat or subagent turn holds the agent lock (see `DEBUGGING.md`).

## Testing and CI

Both workspaces use Vitest (`vitest run`).

- **Client** — tests live next to their source (`client/src/**/*.test.ts(x)`) or in `client/tests/`. Component and hook tests opt into a DOM with a `// @vitest-environment happy-dom` comment at the top of the file and use Testing Library.
- **Server** — tests live in `server/tests/` and beside some sources (`server/src/**/*.test.ts`, mainly `services/commandApproval/`). `server/vitest.config.ts` raises the per-test timeout to 15 s (several suites spawn real git repositories and fake `claude`/`agy` CLIs) and runs `tests/setup/isolateHome.ts` first, which gives every test file a temporary `HOME` so nothing touches the real `~/.iodine`.
- **End-to-end** — `server/tests/e2e/agentFlows.test.ts` runs the real server over HTTP with the scripted model (`IODINE_TEST_MODE=1`, `IODINE_SCRIPTED_MODEL_SCRIPT`) in place of an LLM. It needs no API keys. Add a scenario when changing an agent flow it covers.
- **Model catalog** — `server/src/services/modelCatalog.generated.ts` is generated from `client/src/providers.ts`. `server/tests/modelCatalog.test.ts` fails when it is stale; run `npm run sync-models --workspace=server`.

GitHub Actions (`.github/workflows/`):

| Workflow | Trigger | Steps |
|----------|---------|-------|
| `client-ci.yml` | Push or PR to `main` touching `client/**`, `package.json`, `package-lock.json`, or the workflow | Node 22, `npm ci`, `npm test` |
| `server-ci.yml` | Push or PR to `main` touching `server/**`, `package.json`, `package-lock.json`, or the workflow | Node 22, `npm ci`, `npm test` |
| `publish.yml` | Push of a `v*` tag | Node 20, `npm ci`, stamp the version from the tag, `npm run build`, `npm publish --access public` |

Both CI workflows run the root `npm test`, so either one runs the client **and** server suites. CI does not run `typecheck` or `build`; run them locally before opening a pull request.

## AI Features

Iodine's AI features are designed to help developers understand and contribute to unfamiliar codebases:

- **Coding Assistant** — A tool-using assistant that can read, search, write, and modify workspace files.
- **Mentor Mode** (Tutor Mode internally) — A read-only, step-by-step walkthrough that opens files and highlights relevant lines without writing code.
- **AI Summary** — Cached tutorial-style explanations for files and directories.
- **Build Assistant** — Project-aware generation of test, build, and run commands.
- **System View** — Interactive architecture diagrams generated from the source code, with links back to implementation.

Provider and model definitions live in `client/src/providers.ts`; provider adapters and agent tools live under `server/src/services/`.

## Extension Points

### Add a client feature

1. Add or update shared types in `client/src/types/`.
2. Add API wrappers in `client/src/api/` when the feature needs server communication.
3. Put reusable stateful behavior in `client/src/hooks/`.
4. Add UI components under the closest existing `client/src/components/` area.
5. Thread the feature through `WorkbenchLayout` when it needs workspace-level state or coordination.

### Add a server route

1. Create a route module under `server/src/routes/`.
2. Register it in `server/src/app.ts`.
3. Keep workspace-path validation and error handling close to the route boundary.
4. Add or update typed client wrappers for the endpoint.

### Add an AI provider

1. Add provider/model metadata in `client/src/providers.ts`, then run `npm run sync-models --workspace=server`. For model-only changes, follow the `update-models` skill in `.claude/skills/`.
2. Implement the provider adapter under `server/src/services/`.
3. Keep tool behavior provider-independent by using the shared agent-tool layer.
4. Update the provider selection UI and documentation.

### Add an agent tool

Agent tools are declared once and exposed to Anthropic, Gemini, and OpenAI automatically. The latest `git_commit_compose` tool is a useful reference implementation.

1. Add the tool's description and JSON parameter schema to `TOOL_SCHEMAS` in `server/src/services/fileTools.ts`. Use a stable `snake_case` name, precise parameter descriptions, and list every mandatory argument in `required`.
2. Implement ordinary workspace/file operations in `executeTool` in the same file. Return a `ToolResult` with `content`, a concise `preview`, and an `error` flag; validate `rootPath`, inputs, and paths before performing work.
3. Implement interactive or client-facing tools in `executeAgentTool` in `server/src/services/agentTools.ts`, before the fallback to `executeTool`. Emit an SSE event with `res.write(...)`, respect `abortSignal.aborted`, and return a normal `ToolResult`. Tools requiring user approval, such as terminal commands, should remain in this layer.
4. Handle any new SSE event in `client/src/hooks/useCodingAssistant.ts`, then connect it to the owning UI state or component. For example, `git_commit_compose` dispatches the `iodine:git-commit-compose` browser event. `WorkbenchLayout` is always mounted, so it listens for the event, stores `pendingCommitMessage`, and opens the Source Control view; `SourceControlPanel` then applies the message once it mounts. Keep listeners for events that can open another view in an ancestor that stays mounted.
5. Update `server/src/prompts/systemPrompt.ts` when the assistant needs explicit guidance about when or how to use the tool. Update specialized prompts as needed, and document user-facing behavior in the closest reference guide.
6. Run `npm run typecheck` and `npm run build`, then test the tool with each supported provider. For client-facing tools, verify the SSE event reaches the UI and that cancellation or missing input fails safely.

A tool usually touches only `fileTools.ts` when it can execute entirely on the server. Tools that trigger UI behavior commonly also touch `agentTools.ts`, `useCodingAssistant.ts`, the relevant UI hook/component, and the system prompt.

### Add a user setting

User settings live in `client/src/settings/` and are opened from **Editor → Settings…**.

- **Schema (`schema.ts`)** — the single source of truth. Each entry in `SETTINGS` declares a namespaced key (`<section>.<name>`, e.g. `editor.vimMode`), `type` (`boolean`, `number`, `string`, `select`), `section`, `label`, optional `description`, and `default`. Groups are listed in `SETTINGS_SECTIONS`.
- **State (`SettingsContext.tsx`)** — `SettingsProvider` wraps the app in `App.tsx`. Read or write a value with the typed hook: `const [vim, setVim] = useSetting('editor.vimMode')`. `useSettings()` exposes all values plus `resetSetting` / `isModified`.
- **Storage (`storage.ts`)** — the provider talks only to the `SettingsStorage` interface. The default backend writes to browser `localStorage` under `iodine-settings`. Only values that differ from their defaults are saved, so changing a default reaches users who never touched it. Unknown keys and values that fail type validation are ignored on load.
- **UI (`components/settings/`)** — `SettingsPage` builds the section sidebar, search, and rows from the schema; `SettingRow` picks a control per setting type.
- **Settings tab** — the page opens as an editor tab with the reserved path `SETTINGS_TAB_PATH` (`iodine://settings`) and `isSettings: true` on its `OpenFile`, created by `openSettings()` in `useOpenFiles.ts`. `EditorArea` renders `SettingsPage` for it instead of Monaco. Code that treats tabs as real files (diffs, breadcrumbs, file watching, AI context) should skip `isSettings` tabs.

Settings are stored per browser **and** per origin (e.g. `localhost:5173`). They apply to every project opened in that browser, but don't carry over to another browser or if the dev server's port changes. File-based storage with export is planned; it should be a new `SettingsStorage` implementation passed to `SettingsProvider`, with no UI changes.

To add a setting:

1. Add an entry to `SETTINGS` in `client/src/settings/schema.ts` (and a section to `SETTINGS_SECTIONS` if it's a new group). It appears on the Settings page automatically.
2. Consume it where needed with `useSetting('<key>')`.
3. For a new setting *type*, extend `SettingDefinition` and `isValidSettingValue` in `schema.ts`, and add a control case in `SettingRow.tsx`.
4. Extend the tests in `client/src/settings/settings.test.tsx` and `client/src/components/settings/SettingsPage.test.tsx`.

Example: `editor.vimMode` sets the default for every editor tab. The per-tab **Enable/Disable Vim** button in `EditorArea` overrides it for that tab for the current session.

## Design Principles

- Help users understand before asking them to act.
- Keep Mentor Mode (Tutor Mode internally) read-only and explicit about what it is showing.
- Ground explanations in files and line ranges from the actual workspace.
- Require explicit approval before running shell commands.
- Prefer shared theme variables over hard-coded colors.
- Keep Iodine easy to fork: use straightforward React, Express, and TypeScript rather than opaque framework abstractions.

## API Reference

The main API areas are:

| Area | Route module |
|------|-------------|
| Files, workspace, iograms, and file watching | `server/src/routes/files.ts` |
| Git integration (`/api/git/*`) | `server/src/routes/files.ts` — see `SOURCE_CONTROL.md` |
| Create, rename, delete | `server/src/routes/create.ts`, `server/src/routes/delete.ts` |
| Agent chat, revert, subagents | `server/src/routes/agent.ts` |
| Terminal command approval | `server/src/routes/terminalCommands.ts` |
| Conversations | `server/src/routes/conversations.ts` |
| AI summaries | `server/src/routes/aiSummary.ts` |
| Proactive help | `server/src/routes/proactive.ts` |
| Build configuration | `server/src/routes/buildConfig.ts` |
| Project metadata (`/api/project`) | `server/src/routes/project.ts` |
| Voice (TTS / STT) | `server/src/routes/tts.ts`, `server/src/routes/stt.ts` |
| Claude Code / Antigravity subagents | `server/src/routes/claudeCode.ts`, `server/src/routes/antigravity.ts`, `server/src/routes/subagentQuota.ts` |

For endpoint payloads and implementation details, inspect the route module and its corresponding client API wrapper.

## Pull Requests

Before opening a pull request:

1. Run `npm test`.
2. Run `npm run typecheck`.
3. Run `npm run build`.
4. Explain user-facing behavior and any changes to AI prompts or tool permissions.
5. Include screenshots or a short recording for meaningful UI changes.
6. Keep documentation in sync with the implementation.
