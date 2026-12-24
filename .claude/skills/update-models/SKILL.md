---
name: update-models
description: Add a new LLM model to Iodine, or deprecate/remove an old one. Use whenever a model ID is added, renamed, retired or re-ranked — for the main chat picker, subagent pools, Claude Code / Antigravity CLI subagents, sophistication tiers, settings defaults, or provider-specific request handling.
---

# Adding or deprecating models in Iodine

**`client/src/providers.ts` is the source of truth.** Every model change starts there. The server gets a generated copy, and most other places derive from it, but a few still key on the ID string. Go through every section below, even when a change looks like a one-line edit to `providers.ts`.

Find stragglers first and last:

```bash
grep -rnE "<old-or-new-model-id>" client/src server/src server/tests docs CLAUDE.md
```

## 1. Main chat picker (client) and the server's copy

After editing `providers.ts`, regenerate the server's copy:

```bash
npm run sync-models --workspace=server   # writes server/src/services/modelCatalog.generated.ts
```

The server can't import client files: it compiles with `rootDir: "src"` and ships only `server/dist`. So `server/scripts/syncModelCatalog.ts` writes `PROVIDER_MODEL_CATALOG`, which is committed. `server/tests/modelCatalog.test.ts` fails when the committed file is out of date. Never edit the generated file by hand.

From the generated catalog the server derives:
- `SUBAGENT_MODEL_CATALOG` (subagent models and their labels).
- `lowestRankedModel(provider)`, the model used when a request names a provider but no model (`routes/agent.ts`, `aiSummary.ts`, `buildConfig.ts`). It picks the provider's lowest sophistication tier, first in picker order on a tie.

| File | What to change |
|------|----------------|
| `client/src/providers.ts` | `PROVIDERS[].models`: `{ id, label }`. Order is display order, and the first model is what `setProvider` selects when switching provider. `DEFAULT_PROVIDER` / `DEFAULT_MODEL` are the first-run choice. |
| `client/src/components/layout/WorkbenchLayout.tsx` | No edit needed, but know the behavior: the saved `iodine-model` in localStorage is kept only if it still exists in its provider's `models`. Otherwise the user falls back to `DEFAULT_MODEL` or that provider's first model. Removing a model silently moves its users to that fallback. |

Adding a new **OpenAI family**? See the comment in `providers.ts`: update `REASONING_MODEL_PREFIXES` and `RESPONSES_API_MODEL_PREFIXES` in `server/src/services/openaiAgent.ts`, or requests go to the wrong API.

## 2. Per-provider request handling (server)

These branch on the model ID. Check each one for a new model, and remove dead entries when retiring one.

| File | Symbol | Why it matters |
|------|--------|----------------|
| `server/src/services/openaiAgent.ts` | `REASONING_MODEL_PREFIXES`, `RESPONSES_API_MODEL_PREFIXES` | Chat Completions vs Responses API, and reasoning parameters. |
| `server/src/services/anthropicAgent.ts` | `LEGACY_THINKING_MODELS` / `getThinkingParam` | Older models need `{ type: 'enabled', budget_tokens }`; everything else gets adaptive thinking. A new model normally needs no change. |
| `server/src/services/geminiAgent.ts` | `supportsThinking` (`model.includes('2.5')`) | Only 2.5 models get a thinking budget. Check whether a new Gemini model should. |

## 3. Subagent catalog and defaults

The client and server each keep their own copy. Change both together.

| File | Symbol | Notes |
|------|--------|-------|
| `server/src/services/subagents/types.ts` | `SUBAGENT_MODEL_CATALOG` | Derived from the generated catalog plus the Claude Code and Antigravity entries. No manual edit. |
| `server/src/services/subagents/types.ts` | `DEFAULT_SUBAGENT_CONFIG.allowedModels` | Server default when a request sends no `allowedModels`. |
| `server/src/services/subagents/types.ts` + `client/src/settings/schema.ts` | `FALLBACK_SUBAGENT_MODEL` | Used when nothing is approved, and Antigravity's fallback. Both copies must name the same, still-existing model. `subagentManager.ts` also falls back to `'gemini-4-hydrogen'` for records with no model. |
| `client/src/settings/schema.ts` | `DEFAULT_SUBAGENT_MODEL_SET` | Models checked by default in **Allowed subagent models**. The options themselves come from `PROVIDERS`, so a model added in step 1 appears there automatically. |

## 4. Sophistication tiers (ranking)

`modelSophistication` / `SOPHISTICATION_RULES` in `server/src/services/subagents/types.ts` map model families to `basic` / `standard` / `advanced`. Subagent roles use the tier to pick a model, through `pickModelForSophistication`. Within a tier, the first model in the user's approved list wins.

- A new model in an existing family (e.g. another `claude-opus-*`) is ranked automatically. Confirm the rule's regex matches it.
- A new family needs a rule. Unmatched models count as `standard`, which may be wrong.
- Update the tier table in `docs/subagents/roles.md`.

## 5. CLI subagent runtimes

**Claude Code** (`docs/subagents/claude-code.md`): the Iodine ID is passed to `claude --model` unchanged (`buildClaudeCodeArgs`). Verify the real CLI accepts it before adding it:

```bash
env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude -p --no-session-persistence \
  --output-format json --model <id> "Reply with just: ok"
```

Check that `modelUsage` names the model. An unknown model prints `[claude-code:unrecognized_model]`. A model the plan can't use returns `is_error` (e.g. Fable on Pro: "requires usage credits").

**Antigravity** (`docs/subagents/antigravity.md`): Iodine's Gemini ID is mapped to agy's ID by `matchAgyModelId` (`server/src/services/subagents/antigravity/binary.ts`), against `agy models`. It tries exact, `-high`, any effort suffix, then the ID without its version number. Check that a new Gemini ID resolves:

```bash
~/.gemini/bin/agy models    # first column is the agy model ID
```

If it doesn't match, extend `matchAgyModelId`. Unmatched models fail the turn on purpose rather than running something outside the approved pool.

## 6. Feature-specific models (not user-selectable)

These are fixed, outside the pickers. Check them when a provider retires a model family.

| File | Model |
|------|-------|
| `server/src/routes/tts.ts`, `client/src/components/right/CodingAssistant.tsx` | Gemini TTS (`gemini-2.5-flash-preview-tts`) |
| `server/src/routes/stt.ts` | Gemini transcription (`gemini-2.5-flash`) |
| `client/src/hooks/geminiMessage.ts` | `GEMINI_LIVE_MODEL` (Live Meeting). Check the new model page's Bidi API limits (e.g. `gemini-live-1` rejects `history_config` and model-role turns) and the transcription config, then hold a short real meeting. |

## Deprecating a model safely

Removing a model is riskier than adding one, because users' saved choices refer to it.

1. **Main picker:** removal is safe. Saved selections fall back (see step 1).
2. **Allowed subagent models:** safe. `normalizePersistedValue` (`client/src/settings/schema.ts`) drops IDs that are no longer options when settings load, and keeps the user's other choices. If nothing is left, subagents use `FALLBACK_SUBAGENT_MODEL`.
3. **Stored subagent records** keep their old `model` string. Resurrecting a **local** subagent with a removed model calls the provider with a dead ID and fails that turn. Claude Code and agy records fail the same way when their CLI drops the model.
4. Remove the ID from every table above, then grep for it, tests included.
5. Never remove the model named by `FALLBACK_SUBAGENT_MODEL` (both copies) or one listed in `DEFAULT_SUBAGENT_CONFIG.allowedModels` / `DEFAULT_SUBAGENT_MODEL_SET` without replacing it. Tests check that all of these exist in `providers.ts`.

## Tests and verification

Tests pin specific IDs, so expect to update them:

- `server/tests/modelCatalog.test.ts` (generated file is current; fallbacks and defaults name real models; lowest-ranked model per provider)
- `server/tests/subagents.test.ts`, `subagentRoles.test.ts`, `claudeCodeSubagent.test.ts`, `antigravitySubagent.test.ts` (its fake `agy models` list mirrors the real one), `subagentQuota.test.ts`, `conversationStore.test.ts`
- `client/src/components/right/ConversationTreeList.test.tsx`, `client/src/components/settings/SettingsPage.test.tsx`, `client/src/settings/settings.test.tsx`

Then run:

```bash
npm run sync-models --workspace=server
cd server && npx tsc --noEmit && npx vitest run
cd client && npx tsc --noEmit -p . && npx vitest run && npm run build
```

Finally, send one real request through each path you touched: the main chat with the new model, a local subagent fork, and the CLI checks in step 5.
