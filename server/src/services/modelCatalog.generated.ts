// Generated from client/src/providers.ts by `npm run sync-models --workspace=server`. Do not edit by hand.

export interface ProviderModelEntry {
  provider: string;
  model: string;
  label: string;
}

/** Every chat model in the picker, in picker order (provider order, then model order). */
export const PROVIDER_MODEL_CATALOG: readonly ProviderModelEntry[] = [
  { provider: "anthropic", model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { provider: "anthropic", model: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { provider: "anthropic", model: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
  { provider: "anthropic", model: "claude-opus-5-6", label: "Claude Opus 5.6" },
  { provider: "anthropic", model: "claude-fable-5-2", label: "Claude Fable 5.2" },
  { provider: "openai", model: "gpt-6-luna", label: "GPT-6 Luna" },
  { provider: "openai", model: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
  { provider: "openai", model: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
  { provider: "openai", model: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
  { provider: "google", model: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { provider: "google", model: "gemini-4-helium", label: "Gemini 4 Helium" },
  { provider: "google", model: "gemini-4-neon", label: "Gemini 4 Neon" },
];
