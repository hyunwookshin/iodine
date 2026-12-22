import { PROVIDERS } from '../providers';

/**
 * Settings registry — the single source of truth for every user setting.
 *
 * To add a setting, add an entry to SETTINGS (and a section to SETTINGS_SECTIONS
 * if it belongs to a new group). The Settings page, persistence, validation and
 * the typed `useSetting` hook are all derived from this file.
 *
 * Keys are namespaced as `<section>.<name>` (e.g. `editor.vimMode`).
 */

export const SETTINGS_SECTIONS = [
  { id: 'editor', label: 'Editor' },
  { id: 'voice', label: 'Voice' },
  { id: 'assistant', label: 'Assistant' },
  { id: 'privacy', label: 'Privacy' },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

interface BaseSetting<T> {
  label: string;
  description?: string;
  section: SettingsSectionId;
  default: T;
}

export interface BooleanSetting extends BaseSetting<boolean> {
  type: 'boolean';
}

export interface NumberSetting extends BaseSetting<number> {
  type: 'number';
  min?: number;
  max?: number;
  step?: number;
}

export interface StringSetting extends BaseSetting<string> {
  type: 'string';
  placeholder?: string;
}

export interface SelectSetting extends BaseSetting<string> {
  type: 'select';
  options: ReadonlyArray<{ value: string; label: string }>;
}

export interface MultiSelectSetting extends BaseSetting<string[]> {
  type: 'multiselect';
  options: ReadonlyArray<{ value: string; label: string; group?: string }>;
  emptyNote?: string;
}

export type SettingDefinition = BooleanSetting | NumberSetting | StringSetting | SelectSetting | MultiSelectSetting;

export const FALLBACK_SUBAGENT_MODEL = 'gemini-4-hydrogen';

const ALL_ROOT_MODEL_OPTIONS: ReadonlyArray<{ value: string; label: string; group: string }> =
  PROVIDERS.flatMap(provider =>
    provider.models.map(model => ({
      value: model.id,
      label: model.label,
      group: provider.label,
    })),
  );

const DEFAULT_SUBAGENT_MODEL_SET = new Set([
  'claude-fable-5-2',
  'gemini-4-hydrogen',
  'gemini-4-helium',
  'gpt-6-luna',
  'gpt-6.2-sol',
]);

const DEFAULT_SUBAGENT_MODELS: string[] = ALL_ROOT_MODEL_OPTIONS
  .map(opt => opt.value)
  .filter(id => DEFAULT_SUBAGENT_MODEL_SET.has(id));

export const SETTINGS = {
  'editor.vimMode': {
    type: 'boolean',
    section: 'editor',
    label: 'Vim Mode',
    description:
      'Enable Vim keybindings in all editor tabs by default. The per-tab "Enable/Disable Vim" button still overrides this for individual tabs.',
    default: false,
  },
  'voice.ttsProvider': {
    type: 'select',
    section: 'voice',
    label: 'Voice Memo provider',
    description:
      'AI provider used for the Voice Memo feature (the speaker icon on assistant messages). This controls text-to-speech only — it does not affect the live meeting, which always uses Gemini Live.',
    options: [
      { value: 'google', label: 'Google (Gemini)' },
      { value: 'openai', label: 'OpenAI' },
    ],
    default: 'google',
  },
  'assistant.autoApproveCommands': {
    type: 'boolean',
    section: 'assistant',
    label: 'Auto-approve terminal commands in all chats',
    description: 'Run terminal commands without asking for approval in every chat, including new chats. Commands can delete files or expose sensitive data. This setting stays on after reload.',
    default: false,
  },
  'assistant.subagentMaxDepth': {
    type: 'number',
    section: 'assistant',
    label: 'Subagent recursion depth',
    description:
      'Maximum fork depth for subagents (1 allows direct children only; 2 allows children and grandchildren).',
    min: 1,
    max: 5,
    step: 1,
    default: 2,
  },
  'assistant.subagentMaxCount': {
    type: 'number',
    section: 'assistant',
    label: 'Maximum subagents per conversation',
    description:
      'Maximum total number of subagents that can be forked within a single root conversation tree.',
    min: 1,
    max: 50,
    step: 1,
    default: 10,
  },
  'assistant.subagentModels': {
    type: 'multiselect',
    section: 'assistant',
    label: 'Allowed subagent models',
    description:
      'Models the parent agent may choose from when forking subagents. If none are checked, Gemini 4 Hydrogen is used as the fallback default.',
    emptyNote: 'No models selected — subagents will fall back to Gemini 4 Hydrogen.',
    options: ALL_ROOT_MODEL_OPTIONS,
    default: DEFAULT_SUBAGENT_MODELS,
  },
  'proactive.churnDetection': {
    type: 'boolean',
    section: 'assistant',
    label: 'Proactive churn detection',
    description:
      'Automatically offer help when the assistant detects you have been active for a while without producing much output. When off, the progress watch (which reviews your actual git diff after an AI reply) still runs.',
    default: false,
  },
  'privacy.redactSecrets': {
    type: 'boolean',
    section: 'privacy',
    label: 'Redact Secrets',
    description:
      'Mask API keys, tokens and passwords as [REDACTED:***] before anything is sent to the AI. When on, the AI only sees masked values and may write the mask back if it edits those lines — turn this off before asking it to edit files that contain secrets.',
    default: true,
  },
} satisfies Record<string, SettingDefinition>;

export type SettingKey = keyof typeof SETTINGS;
/** Widened from the definition's `type` (a literal `default: false` still yields `boolean`). */
type ValueForType<T extends SettingDefinition['type']> =
  T extends 'boolean' ? boolean
  : T extends 'number' ? number
  : T extends 'multiselect' ? string[]
  : string;
export type SettingValue<K extends SettingKey> = ValueForType<(typeof SETTINGS)[K]['type']>;
export type SettingsValues = { [K in SettingKey]: SettingValue<K> };

export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

export function getSettingDefinition(key: SettingKey): SettingDefinition {
  return SETTINGS[key];
}

export function getDefaultSettings(): SettingsValues {
  const values = {} as Record<SettingKey, unknown>;
  for (const key of SETTING_KEYS) {
    const def = SETTINGS[key];
    values[key] = Array.isArray(def.default) ? [...def.default] : def.default;
  }
  return values as SettingsValues;
}

export function areSettingValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return false;
}

/** Guards against stale or hand-edited persisted values. */
export function isValidSettingValue(def: SettingDefinition, value: unknown): boolean {
  switch (def.type) {
    case 'boolean': return typeof value === 'boolean';
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return false;
      if (def.min !== undefined && value < def.min) return false;
      if (def.max !== undefined && value > def.max) return false;
      return true;
    case 'string':  return typeof value === 'string';
    case 'select':  return typeof value === 'string' && def.options.some(o => o.value === value);
    case 'multiselect':
      return Array.isArray(value)
        && value.every(v => typeof v === 'string' && def.options.some(o => o.value === v));
  }
}
