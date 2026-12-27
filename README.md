<p align="center">
  <img src="images/iodine_logo_2-preview.png" alt="Iodine" width="140" />
</p>

<h1 align="center">Iodine, the Multi-Agent Editor</h1>

<p align="center">An editor for working with a team of AI agents. Fan work out to parallel subagents (Iodine's own, Claude Code, or Antigravity), review every change in one view with each line attributed to the agent that wrote it, and jump straight to the tool call behind it. Switch to Mentor mode when you want to understand the code yourself.</p>

<p align="center">
<a href="https://www.youtube.com/watch?v=Ry94KO0yMK0&t=3s"><b>Multi-Agent Demo</b></a> · <a href="https://youtu.be/jy0Sb1kLzgo">Full Demo Part 1</a> · <a href="https://youtu.be/oifjOz1BLVk">Full Demo Part 2</a> · <a href="https://youtube.com/shorts/VeYM4Gd6_Pc?feature=share">Demo 1</a> · <a href="https://youtu.be/DFy1F0CQmN8">Demo 2</a> · <a href="https://www.youtube.com/watch?v=66pxz-CJ_sg">Demo 4</a> · <a href="https://youtu.be/DzGt5jQaSo8">Demo 5</a>
</p>

<img width="1279" height="689" alt="Iodine screenshot" src="https://github.com/user-attachments/assets/7fbbe29e-9f30-4b1f-8ab4-6e204e36e84d" />

## Installation

```bash
npm install -g iodine-ide
```

Requires **Node.js 18+** and at least one AI provider API key (Anthropic, OpenAI, or Google).

```bash
export ANTHROPIC_API_KEY=sk-ant-...   # or OPENAI_TOKEN / GEMINI_API_KEY

iodine
```

On Windows (PowerShell), set the key permanently, then restart your terminal and run `iodine`:

```powershell
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", "<your-key>", "User")   # or OPENAI_TOKEN / GEMINI_API_KEY
```

Anthropic keys are also auto-detected from `~/.anthropic/api_key` (on Windows: `%USERPROFILE%\.anthropic\api_key`).

> **Quick reference (returning users)**
>
> - **Launch:** Run `iodine` in a terminal. It starts the server and opens http://localhost:3001 in your browser. If no browser opens, visit that address yourself. Keep the terminal open while you work, and press `Ctrl+C` to stop Iodine.
> - **Use a different port:** Set `PORT` before launching, then open `http://localhost:<port>`:
>
>   ```bash
>   PORT=4000 iodine
>   ```
>
>   ```powershell
>   $env:PORT = "4000"; iodine   # PORT stays set for this PowerShell window
>   ```
>
> - **Update:** `npm install -g iodine-ide@latest` — refreshes an existing global npm installation.

### Environment Variables

`iodine` does not take CLI flags; configuration is read from shell environment variables (or a root `.env` file when running from source):

| Variable | Purpose |
|----------|---------|
| `ANTHROPIC_API_KEY` | Anthropic API key (also auto-detected from `~/.anthropic/api_key`) |
| `OPENAI_TOKEN` | OpenAI API key (used for OpenAI chat, Voice Memo TTS, and STT) |
| `GEMINI_API_KEY` | Google AI API key (used for Gemini chat, Live voice sessions, Voice Memo TTS, and STT) |
| `PORT` | Server port (default `3001`) |
| `IODINE_CLAUDE_BIN` | Optional path or command name override for the `claude` CLI binary |
| `IODINE_AGY_BIN` | Optional path or command name override for the Antigravity `agy` CLI binary |
| `IODINE_AUTO_APPROVE` | Set `1` or `true` (macOS/Linux) for compatibility with legacy saved command approval rules |

## AI Providers & Models

Switch providers and models directly in the Conversation panel (**Google Gemini 4 Helium** is selected by default):

- **Anthropic:** `Claude Sonnet 5.5`, `Claude Opus 5.5`, `Claude Sonnet 5.6`, `Claude Opus 5.6`, `Claude Fable 5.2`
- **OpenAI:** `GPT-6 Luna`, `GPT-6.2 Sol`, `GPT-6.2 Astra`, `GPT-6.3 Astra`
- **Google:** `Gemini 4 Hydrogen`, `Gemini 4 Helium`, `Gemini 4 Neon`

Voice features use provider keys as follows: **Live voice sessions** always use **Gemini Live** (`GEMINI_API_KEY`), while **Voice Memo** (text-to-speech) and **speech-to-text** support Google or OpenAI (configured in **Editor → Settings… → Voice**).

## Features

### Multi-Agent Coding & Review

- **Conversation (Coding Assistant)** — tool-using assistant for reading (including images), searching, editing, running terminal commands, fetching public `https://` docs (`web_fetch`, with one-time URL approval), and scheduling non-blocking wait timers (`set_timer`), with per-edit **Revert** snapshots and message queuing
- **Subagents** — delegate to parallel local, Claude Code and Antigravity subagents with specialist roles, watch them work in the live agent tree, and keep them from overwriting each other's edits (see [Subagents](#subagents))
- **Diff Mode & line attribution** — switch **Editor → Settings… → View mode** to **Diff Mode** to review all uncommitted changes against `HEAD` in one scrollable hunk view with line-level attribution chips (showing whether the user, parent agent, local subagent, Claude Code, Antigravity, or an external tool wrote each line and jumping to the tool call); click any line to edit it in File Mode
- **Approvals & privacy controls** — terminal commands require approval unless matched by saved per-workspace rules (**Editor → Command Approvals…**) or explicitly pre-approved; **Redact Secrets** (on by default under **Privacy**) masks keys and tokens before sending context to the AI, and `.NO_AGENT_ACCESS` globs block agents from reading or writing sensitive paths

### Mentor Mode

Turn on **Mentor** next to Send (or **Settings → Assistant → Mentor mode**; off by default) to learn the code instead of delegating it:

- **Guided walkthroughs** — the assistant opens files, highlights line and column ranges, and explains code one block at a time
- **Live voice sessions & whiteboard** — real-time conversation via Gemini Live that reads files, navigates code, shares an interactive **Meeting Whiteboard**, and drops a full transcript and meeting notes back into the chat
- **Voice Memo** — have replies read aloud as a short spoken summary

Subagents are unavailable while Mentor mode is on. Voice input (the mic next to Send) works in both modes.

### Exploration & Documentation

- **Polished documentation** — cached per-file and per-directory AI summaries (with stale/obsolete detection and regeneration), Markdown preview with scroll sync, wiki-style relative link and inline code path navigation, and an **Outline** sidebar with active heading tracking
- **Iogram (System View)** — interactive architecture graph generated from the codebase with a paired JSON editor, auto-layout, and clickable file/line links (plus reverse lookup from the editor):
  - **Multiple graphs & auto-matching:** Keep several graphs per project; Iodine automatically displays the one covering your open files, or suggests one from open tabs, agent-touched files, or recent commits.
  - **Open-file & Git-based generation:** Generate graphs seeded from your currently open files or directly from Git (**Generate for changes** for uncommitted staged, unstaged, and untracked files, or **Generate for last commit** when clean).
  - **Large-workspace scoping:** In workspaces with more than 160 files, graphs cover up to 160 non-ignored, non-binary files discovered breadth-first from your seed files.

### Workspace Tools

- **Source Control** sidebar (stage, unstage, discard, commit, branches, pull/push/fetch tags, commit history diffs, and AI commit drafting/sync), **Context** sidebar (files touched in past conversations), **Build** tab (AI-generated and saved Test/Build/Run commands plus **Open URL** iframe tabs), multi-tab integrated terminal, dedicated Image and PDF viewers, Vim Mode, and Light/Dark themes

## Subagents

The coding assistant can delegate work to isolated child subagents (foreground or parallel background) and resurrect completed children with `message_subagent` without consuming extra quota slots. Subagents can be inspected live in the conversation tree and agent tree view.

- **Prerequisites:** Keep **Mentor mode** off (the default), and enable **Auto-approve terminal commands in all chats** in **Editor → Settings… → Assistant** (or **Approve All (this chat)**) to allow subagent forking.
- **Delegation levels (`0–5`):** Control how eagerly the parent forks and what subagents may do (`0` Off, `1` Research, `2` Verify & Ops, `3` Plan Edits, `4` Autonomous, `5` Full Auto), alongside max depth (`1–5`), max count (`1–50`), and allowed models.
- **Subagent roles:** Built-in specialist roles (**Code Reviewer**, **UX Reviewer**, **Architecture Reviewer**, **Refactoring Subagent**, **Planning Subagent**, **Test Writer**) plus custom roles, with enforced read-only caps and automatic sophistication-tier (`basic` / `standard` / `advanced`) model selection.
- **External CLI runtimes:** In addition to Iodine-hosted local subagents, you can enable headless **Claude Code** (`claude -p`) and **Antigravity CLI** (`agy`) subagents in **Settings → Assistant → Allowed subagent models** (each includes a **Setup & Verify…** wizard). These use your signed-in CLI account quota rather than API keys, save session/conversation IDs for terminal resume, and sync external turns back into Iodine. Enabling **Optimize Subscription Usage** checks remaining CLI quota first and overflows to local API subagents when quota is low.
- **Concurrent edit guard:** Prevents parallel agents from silently overwriting each other's mid-turn edits (advisory marker files are provided to CLI runtimes).

For details, see [Claude Code](docs/subagents/claude-code.md), [Antigravity](docs/subagents/antigravity.md), [Subagent Roles](docs/subagents/roles.md), and [Concurrent File Edits](docs/subagents/file-conflicts.md).

## Planning mode

Ask the agent to draft a plan before implementing a change. In planning mode, it can list, search, read, and open project files (and fetch public `https://` docs via `web_fetch` with approval), but it cannot edit project files or run Git commands. It can write only to the workspace plan at `~/.iodine/<workspace-hash>/plan.md`, and entering planning mode aborts any running background subagents.

Before drafting, the agent can present a short interactive questionnaire (**Planning questions**) to clarify ambiguous requirements. When drafted, the plan opens in the editor with interactive step checkboxes.

On macOS and Linux, the agent can request one read-only command at a time: `cat`, `grep`, `ls`, `pwd`, `head`, `tail`, `wc`, `stat`, `du`, `cut`, or `readlink`. Normal approval rules apply. Commands run without a shell, so use `grep -n 'TODO' README.md` rather than `cat README.md | grep TODO`. Pipes, redirects, command substitution, and long-running commands are blocked. On Windows, use the file tools instead.

After you approve the plan and the agent leaves planning mode, normal project edits resume. The agent’s file tools can no longer read or edit the plan directly. To track progress, the agent can check or uncheck steps with `set_plan_step` and append timestamped notes with `append_plan_note`. To revise the plan itself, re-enter planning mode. These file-tool restrictions do not sandbox terminal commands outside planning mode.

## Running from source

```bash
git clone https://github.com/hyunwookshin/iodine.git
cd iodine
npm install
cp .env.example .env  # add your API keys
npm run dev
```

- Client: http://localhost:5173
- Server: http://localhost:3001

```bash
npm test           # run the test suite
npm run build      # production build
npm run typecheck  # TypeScript checks across the monorepo
```

For architecture details, source control reference, debugging notes, and headless CLI subagent runtimes, see:
- [Contributing Guide](CONTRIBUTING.md)
- [Source Control Integration](SOURCE_CONTROL.md)
- [Debugging Notes](DEBUGGING.md)
- Subagents: [Claude Code](docs/subagents/claude-code.md) · [Antigravity](docs/subagents/antigravity.md) · [Roles](docs/subagents/roles.md) · [File Conflicts](docs/subagents/file-conflicts.md)

