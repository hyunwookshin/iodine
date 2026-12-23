import fs from 'fs';
import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '../../client/src/providers';
import { GENERATED_CATALOG_PATH, renderModelCatalog } from '../scripts/syncModelCatalog';
import {
  DEFAULT_SUBAGENT_CONFIG,
  FALLBACK_SUBAGENT_MODEL,
  SUBAGENT_MODEL_CATALOG,
  lowestRankedModel,
} from '../src/services/subagents/types';

describe('model catalog follows client/src/providers.ts', () => {
  it('has an up-to-date generated catalog (run `npm run sync-models --workspace=server` if this fails)', () => {
    expect(fs.readFileSync(GENERATED_CATALOG_PATH, 'utf-8')).toBe(renderModelCatalog());
  });

  it('offers every picker model to subagents with its label, plus the CLI runtimes', () => {
    const pickerModels = PROVIDERS.flatMap(p => p.models.map(m => ({ provider: p.id, model: m.id, label: m.label })));
    expect(SUBAGENT_MODEL_CATALOG.slice(0, pickerModels.length)).toEqual(pickerModels);
    expect(SUBAGENT_MODEL_CATALOG.map(s => s.model).slice(pickerModels.length)).toEqual(['claude-code', 'antigravity']);
  });

  it('only refers to models that exist in the picker', () => {
    const ids = new Set(PROVIDERS.flatMap(p => p.models.map(m => m.id)));
    expect(ids.has(FALLBACK_SUBAGENT_MODEL.model)).toBe(true);
    for (const id of DEFAULT_SUBAGENT_CONFIG.allowedModels) expect(ids.has(id)).toBe(true);
  });

  it('falls back to the lowest-ranked model of the requested provider', () => {
    // No basic-tier Anthropic model: the first standard one (Sonnet) wins over Opus/Fable.
    expect(lowestRankedModel('anthropic')).toBe('claude-sonnet-5-5');
    expect(lowestRankedModel('openai')).toBe('gpt-6-luna');
    expect(lowestRankedModel('google')).toBe('gemini-4-hydrogen');
    // Unknown providers use the first provider's list.
    expect(lowestRankedModel('mystery')).toBe(lowestRankedModel(PROVIDERS[0].id));
  });
});
