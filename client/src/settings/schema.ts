import { PROVIDERS } from '../providers';
import { DEFAULT_SUBAGENT_ROLES, isValidSubagentRoleList, type SubagentRole } from './subagentRoles';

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

export interface SettingPrerequisite {
  /** Boolean setting key that must be enabled before this setting is active. */
  key: string;
  /** Explanation shown while the prerequisite setting is off. */
  message: string;
}

export interface SettingBlocker {
  /** Boolean setting key that disables this setting while it equals `value`. */
  key: string;
  value: boolean;
  /** Explanation shown while the setting is blocked. */
  message: string;
  /** Label of the button that flips the blocking setting. */
  actionLabel: string;
}

interface BaseSetting<T> {
  label: string;
  description?: string;
  section: SettingsSectionId;
  default: T;
  requires?: SettingPrerequisite;
  blockedBy?: SettingBlocker;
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

export interface MultiSelectOption {
  value: string;
  label: string;
  group?: string;
  badge?: string;
  badgeVariant?: 'claude-code' | 'antigravity';
  note?: string;
}

export interface MultiSelectSetting extends BaseSetting<string[]> {
  type: 'multiselect';
  options: ReadonlyArray<MultiSelectOption>;
  emptyNote?: string;
}

export interface SliderStop {
  value: number;
  label: string;
  description: string;
}

export interface SliderSetting extends BaseSetting<number> {
  type: 'slider';
  min: number;
  max: number;
  step?: number;
  stops: ReadonlyArray<SliderStop>;
}

export interface RolesSetting extends BaseSetting<SubagentRole[]> {
  type: 'roles';
}

export type SettingDefinition =
  | RolesSetting
  | BooleanSetting
  | NumberSetting
  | StringSetting
  | SelectSetting
  | MultiSelectSetting
  | SliderSetting;

export const SUBAGENT_DELEGATION_STOPS: ReadonlyArray<SliderStop> = [
  {
    value: 0,
    label: 'Off',
    description:
      'No subagents unless absolutely needed (or explicitly requested). The parent agent handles work directly.',
  },
  {
    value: 1,
    label: 'Research',
    description:
      'Read-only subagents only — codebase exploration, external research, and searching documentation or websites. No code edits or mutating commands.',
  },
  {
    value: 2,
    label: 'Verify & Ops',
    description:
      'Everything in level 1 plus terminal runs to run tests, validate, review, and deploy or configure remote servers. Code edits remain in the parent agent.',
  },
  {
    value: 3,
    label: 'Plan Edits',
    description:
      'Advanced workflows including code editing and taking up tasks from the shared plan. The parent agent uses the plan more often to coordinate with subagents.',
  },
  {
    value: 4,
    label: 'Autonomous',
    description:
      'More autonomous subagents handling ambiguous tasks from the plan or directly from the parent — exploring, giving suggestions, communicating edit plans, and executing edits with tests.',
  },
  {
    value: 5,
    label: 'Full Auto',
    description:
      'Subagents autonomously handle substantial, complex problem subsets end-to-end (including design, tests, and remote deployments), except modifying plans or making uncoordinated broad changes. The parent agent still does due diligence to decompose the problem effectively and assign well-defined, non-trivial subsets rather than lazily deferring the whole task.',
  },
];

export const FALLBACK_SUBAGENT_MODEL = 'gemini-4-hydrogen';
export const CLAUDE_CODE_MODEL_ID = 'claude-code';
export const ANTIGRAVITY_MODEL_ID = 'antigravity';

const ALL_ROOT_MODEL_OPTIONS: ReadonlyArray<MultiSelectOption> = [
  ...PROVIDERS.flatMap(provider =>
    provider.models.map(model => ({
      value: model.id,
      label: model.label,
      group: provider.label,
    })),
  ),
  {
    value: CLAUDE_CODE_MODEL_ID,
    label: 'Claude Code',
    group: 'Claude Code',
    badge: 'Claude Code',
    badgeVariant: 'claude-code',
    note: 'Headless CLI agent · runs one of the Claude models checked above (your Claude Code default if none) · uses your Claude Code login quota · saves session ID for console resume · cannot fork child subagents · Note: Iodine’s secret firewall redacts synced transcripts locally, but cannot intercept what Claude Code sends directly to Anthropic.',
  },
  {
    value: ANTIGRAVITY_MODEL_ID,
    label: 'Antigravity CLI',
    group: 'Antigravity CLI',
    badge: 'Antigravity',
    badgeVariant: 'antigravity',
    note: 'Headless `agy` CLI agent · runs one of the Gemini models checked above (Gemini 4 Hydrogen if none) · uses your signed-in Google/Workspace Antigravity account quota (strips GEMINI_API_KEY) · saves conversation ID to audit or resume in `agy` terminal · cannot fork child subagents · Note: Iodine’s secret firewall redacts synced transcripts locally, but cannot intercept what `agy` sends directly to Google.',
  },
];

const DEFAULT_SUBAGENT_MODEL_SET = new Set([
  'claude-fable-5-2',
  'gemini-4-hydrogen',
  'gemini-4-helium',
  'gpt-6-luna',
  'gpt-6.2-sol',
]);

const BLOCKED_BY_MENTOR_MODE: SettingBlocker = {
  key: 'assistant.mentorMode',
  value: true,
  message: 'Subagents are unavailable while Mentor mode is on.',
  actionLabel: 'Turn off Mentor mode',
};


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
  'editor.viewMode': {
    type: 'select',
    section: 'editor',
    label: 'View mode',
    description:
      'File Mode shows files as they are. Diff Mode shows every uncommitted change in the workspace against the last commit (git HEAD) in one scrollable view, hunks only, with each file collapsible; click a line to edit it. Files without changes open normally. Outside a git repository files always open in File Mode.',
    options: [
      { value: 'file', label: 'File Mode' },
      { value: 'diff', label: 'Diff Mode' },
    ],
    default: 'diff',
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
  'assistant.mentorMode': {
    type: 'boolean',
    section: 'assistant',
    label: 'Mentor mode',
    description:
      'The assistant walks you through the code one step at a time, highlighting lines in the editor as it explains, with live meetings and Voice Memo. Same as the Mentor switch next to Send. Subagents are unavailable while this is on.',
    default: false,
  },
  'assistant.autoApproveCommands': {
    type: 'boolean',
    section: 'assistant',
    label: 'Auto-approve terminal commands in all chats',
    description: 'Run terminal commands without asking for approval in every chat, including new chats. Commands can delete files or expose sensitive data. This setting stays on after reload.',
    default: false,
  },
  'assistant.subagentDelegationLevel': {
    type: 'slider',
    section: 'assistant',
    blockedBy: BLOCKED_BY_MENTOR_MODE,
    label: 'Subagent delegation level',
    description:
      'Controls how eagerly the parent agent forks subagents and what scope of work they may perform (from 0 = none unless needed to 5 = fully autonomous delegation).',
    requires: {
      key: 'assistant.autoApproveCommands',
      message: 'Prerequisite: enable "Auto-approve terminal commands in all chats" above to allow subagent forking and adjust this slider.',
    },
    min: 0,
    max: 5,
    step: 1,
    stops: SUBAGENT_DELEGATION_STOPS,
    default: 3,
  },
  'assistant.subagentMaxDepth': {
    type: 'number',
    section: 'assistant',
    blockedBy: BLOCKED_BY_MENTOR_MODE,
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
    blockedBy: BLOCKED_BY_MENTOR_MODE,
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
    blockedBy: BLOCKED_BY_MENTOR_MODE,
    label: 'Allowed subagent models',
    description:
      'Models (and headless CLI agents like Claude Code and Antigravity CLI) the parent agent may choose from when forking subagents. If none are checked, Gemini 4 Hydrogen is used as the fallback default.',
    emptyNote: 'No models selected — subagents will fall back to Gemini 4 Hydrogen.',
    options: ALL_ROOT_MODEL_OPTIONS,
    default: DEFAULT_SUBAGENT_MODELS,
  },
  'assistant.optimizeSubscriptionUsage': {
    type: 'boolean',
    section: 'assistant',
    blockedBy: BLOCKED_BY_MENTOR_MODE,
    label: 'Optimize Subscription Usage',
    description:
      'Prefer subscription-backed Antigravity CLI (agy) and Claude Code subagents first to minimize API token spend, checking remaining subscription quota before delegating. When remaining quota is insufficient or risky for the task, the parent agent pads or overflows work to 1 or more API-billed local subagents — or pauses to confirm with you first if you explicitly requested Claude Code or Antigravity.',
    default: false,
  },
  'assistant.subagentRoles': {
    type: 'roles',
    section: 'assistant',
    blockedBy: BLOCKED_BY_MENTOR_MODE,
    label: 'Subagent roles',
    description:
      'Specialist roles the parent agent can wrap a subagent in. The parent sees only each role\'s title and brief; the instruction goes to the subagent. Read-only roles cannot edit files on any runtime, and sophistication picks the model tier from the approved pool unless the parent names a model.',
    default: DEFAULT_SUBAGENT_ROLES,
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
  : T extends 'number' | 'slider' ? number
  : T extends 'multiselect' ? string[]
  : T extends 'roles' ? SubagentRole[]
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
    values[key] = Array.isArray(def.default) ? [...def.default] as typeof def.default : def.default;
  }
  return values as SettingsValues;
}

export function areSettingValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => areSettingValuesEqual(v, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length
      && ka.every(k => areSettingValuesEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

/**
 * Adjusts a persisted value before validation so a removed option doesn't discard the rest:
 * a multiselect keeps the options that still exist and drops the ones that don't (e.g. a
 * model removed from providers.ts rolls off the allowed subagent models).
 */
export function normalizePersistedValue(def: SettingDefinition, value: unknown): unknown {
  if (def.type === 'multiselect' && Array.isArray(value)) {
    return value.filter(v => typeof v === 'string' && def.options.some(o => o.value === v));
  }
  return value;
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
    case 'roles':
      return isValidSubagentRoleList(value);
    case 'slider':
      return typeof value === 'number'
        && Number.isFinite(value)
        && value >= def.min
        && value <= def.max
        && def.stops.some(s => s.value === value);
  }
}
