// @vitest-environment happy-dom

import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SETTINGS,
  SETTING_KEYS,
  DEFAULT_SUBAGENT_ROLES,
  FALLBACK_SUBAGENT_MODEL,
  SettingsProvider,
  areSettingValuesEqual,
  getDefaultSettings,
  makeRoleId,
  isValidSettingValue,
  localStorageSettingsStorage,
  useSetting,
  useSettings,
  type SettingsStorage,
} from './index';
import { withDefaults } from './SettingsContext';

const STORAGE_KEY = 'iodine-settings';

function memoryStorage(initial: Record<string, unknown> = {}) {
  let data = { ...initial };
  const storage: SettingsStorage & { data: () => Record<string, unknown> } = {
    load: () => ({ ...data }),
    save: overrides => { data = { ...overrides }; },
    data: () => data,
  };
  return storage;
}

const wrapperWith = (storage?: SettingsStorage) =>
  ({ children }: { children: ReactNode }) => <SettingsProvider storage={storage}>{children}</SettingsProvider>;

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('settings schema', () => {
  it('derives defaults from every registered setting', () => {
    const defaults = getDefaultSettings();
    for (const key of SETTING_KEYS) expect(defaults[key]).toEqual(SETTINGS[key].default);
    expect(defaults['editor.vimMode']).toBe(false);
    expect(defaults['editor.viewMode']).toBe('diff');
    expect(defaults['assistant.subagentDelegationLevel']).toBe(3);
    expect(defaults['assistant.subagentMaxDepth']).toBe(2);
    expect(defaults['assistant.subagentMaxCount']).toBe(10);
    expect(Array.isArray(defaults['assistant.subagentModels'])).toBe(true);
    expect(defaults['assistant.optimizeSubscriptionUsage']).toBe(false);
  });

  it('validates values by setting type', () => {
    expect(isValidSettingValue({ type: 'boolean', section: 'editor', label: 'b', default: false }, true)).toBe(true);
    expect(isValidSettingValue({ type: 'boolean', section: 'editor', label: 'b', default: false }, 'true')).toBe(false);
    expect(isValidSettingValue({ type: 'number', section: 'editor', label: 'n', default: 1, min: 1, max: 5 }, NaN)).toBe(false);
    expect(isValidSettingValue({ type: 'number', section: 'editor', label: 'n', default: 1, min: 1, max: 5 }, 0)).toBe(false);
    expect(isValidSettingValue({ type: 'number', section: 'editor', label: 'n', default: 1, min: 1, max: 5 }, 3)).toBe(true);
    const select = { type: 'select' as const, section: 'editor' as const, label: 's', default: 'a', options: [{ value: 'a', label: 'A' }] };
    expect(isValidSettingValue(select, 'a')).toBe(true);
    expect(isValidSettingValue(select, 'z')).toBe(false);
    const multi = { type: 'multiselect' as const, section: 'assistant' as const, label: 'm', default: ['a'], options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] };
    expect(isValidSettingValue(multi, [])).toBe(true);
    expect(isValidSettingValue(multi, ['a', 'b'])).toBe(true);
    expect(isValidSettingValue(multi, ['a', 'unknown'])).toBe(false);
    const slider = {
      type: 'slider' as const,
      section: 'assistant' as const,
      label: 'level',
      default: 2,
      min: 0,
      max: 2,
      step: 1,
      stops: [
        { value: 0, label: 'Zero', description: 'None' },
        { value: 1, label: 'One', description: 'Low' },
        { value: 2, label: 'Two', description: 'High' },
      ],
    };
    expect(isValidSettingValue(slider, 0)).toBe(true);
    expect(isValidSettingValue(slider, 2)).toBe(true);
    expect(isValidSettingValue(slider, 1.5)).toBe(false);
    expect(isValidSettingValue(slider, 3)).toBe(false);
    expect(isValidSettingValue(slider, -1)).toBe(false);
    expect(isValidSettingValue(slider, '1')).toBe(false);
  });
});

describe('localStorageSettingsStorage', () => {
  it('returns {} when nothing is stored or the JSON is corrupt', () => {
    expect(localStorageSettingsStorage.load()).toEqual({});
    localStorage.setItem(STORAGE_KEY, '{not json');
    expect(localStorageSettingsStorage.load()).toEqual({});
    localStorage.setItem(STORAGE_KEY, '[1,2]');
    expect(localStorageSettingsStorage.load()).toEqual({});
  });

  it('round-trips saved overrides', () => {
    localStorageSettingsStorage.save({ 'editor.vimMode': true });
    expect(localStorageSettingsStorage.load()).toEqual({ 'editor.vimMode': true });
  });
});

describe('SettingsProvider', () => {
  it('uses defaults when nothing is persisted', () => {
    const { result } = renderHook(() => useSetting('editor.vimMode'), { wrapper: wrapperWith(memoryStorage()) });
    expect(result.current[0]).toBe(false);
  });

  it('hydrates valid persisted values and ignores invalid or unknown ones', () => {
    const valid = renderHook(() => useSetting('editor.vimMode'), {
      wrapper: wrapperWith(memoryStorage({ 'editor.vimMode': true, 'unknown.key': 1 })),
    });
    expect(valid.result.current[0]).toBe(true);

    const invalid = renderHook(() => useSetting('editor.vimMode'), {
      wrapper: wrapperWith(memoryStorage({ 'editor.vimMode': 'yes' })),
    });
    expect(invalid.result.current[0]).toBe(false);
  });

  it('ships valid default subagent roles and validates role lists', () => {
    const def = SETTINGS['assistant.subagentRoles'];
    expect(DEFAULT_SUBAGENT_ROLES.map(r => r.id)).toEqual([
      'code-reviewer', 'ux-reviewer', 'architecture-reviewer', 'refactoring', 'planning', 'test-writer',
    ]);
    expect(isValidSettingValue(def, DEFAULT_SUBAGENT_ROLES)).toBe(true);
    expect(isValidSettingValue(def, [])).toBe(true);
    const reviewer = DEFAULT_SUBAGENT_ROLES[0];
    expect(isValidSettingValue(def, [reviewer, reviewer])).toBe(false);
    expect(isValidSettingValue(def, [{ ...reviewer, id: 'Bad ID' }])).toBe(false);
    expect(isValidSettingValue(def, [{ ...reviewer, sophistication: 'genius' }])).toBe(false);
    expect(isValidSettingValue(def, [{ ...reviewer, title: 'x'.repeat(61) }])).toBe(false);
    expect(isValidSettingValue(def, 'roles')).toBe(false);
    // Empty title/instruction is allowed while editing; the server skips such roles.
    expect(isValidSettingValue(def, [{ ...reviewer, title: '', instruction: '' }])).toBe(true);

    expect(makeRoleId('Timer Agent!', new Set())).toBe('timer-agent');
    expect(makeRoleId('Timer Agent', new Set(['timer-agent']))).toBe('timer-agent-2');
    expect(makeRoleId('***', new Set())).toBe('role');
  });

  it('compares role lists by value so an unchanged copy is not saved as an override', () => {
    const copy = JSON.parse(JSON.stringify(DEFAULT_SUBAGENT_ROLES));
    expect(areSettingValuesEqual(copy, DEFAULT_SUBAGENT_ROLES)).toBe(true);
    copy[0].readOnly = false;
    expect(areSettingValuesEqual(copy, DEFAULT_SUBAGENT_ROLES)).toBe(false);

    const storage = memoryStorage({ 'assistant.subagentRoles': JSON.parse(JSON.stringify(DEFAULT_SUBAGENT_ROLES)) });
    const { result } = renderHook(() => useSettings(), { wrapper: wrapperWith(storage) });
    expect(result.current.isModified('assistant.subagentRoles')).toBe(false);

    const edited = DEFAULT_SUBAGENT_ROLES.map((r, i) => (i === 0 ? { ...r, sophistication: 'basic' as const } : r));
    act(() => result.current.setSetting('assistant.subagentRoles', edited));
    expect(result.current.isModified('assistant.subagentRoles')).toBe(true);
    expect((storage.data()['assistant.subagentRoles'] as typeof edited)[0].sophistication).toBe('basic');
  });

  it('fills settings missing from older state with their defaults', () => {
    const complete = getDefaultSettings();
    expect(withDefaults(complete)).toBe(complete);

    const { ['assistant.subagentRoles']: _dropped, ...stale } = { ...complete, 'editor.vimMode': true };
    const filled = withDefaults(stale);
    expect(filled['assistant.subagentRoles']).toEqual(SETTINGS['assistant.subagentRoles'].default);
    expect(filled['editor.vimMode']).toBe(true);
  });

  it('drops a removed model from the saved subagent models and keeps the rest', () => {
    const { result } = renderHook(() => useSetting('assistant.subagentModels'), {
      wrapper: wrapperWith(memoryStorage({ 'assistant.subagentModels': ['claude-opus-5-5', 'claude-retired-1-0', 'claude-code'] })),
    });
    expect(result.current[0]).toEqual(['claude-opus-5-5', 'claude-code']);

    // Only removed models: the list is empty, and subagents use the fallback model.
    const { result: onlyRemoved } = renderHook(() => useSetting('assistant.subagentModels'), {
      wrapper: wrapperWith(memoryStorage({ 'assistant.subagentModels': ['claude-retired-1-0'] })),
    });
    expect(onlyRemoved.current[0]).toEqual([]);
  });

  it('only checks real models by default', () => {
    const options = new Set(SETTINGS['assistant.subagentModels'].options.map(o => o.value));
    for (const id of SETTINGS['assistant.subagentModels'].default) expect(options.has(id)).toBe(true);
    expect(options.has(FALLBACK_SUBAGENT_MODEL)).toBe(true);
  });

  it('persists only values that differ from defaults', () => {
    const storage = memoryStorage();
    const { result } = renderHook(() => useSettings(), { wrapper: wrapperWith(storage) });

    act(() => result.current.setSetting('editor.vimMode', true));
    expect(result.current.values['editor.vimMode']).toBe(true);
    expect(result.current.isModified('editor.vimMode')).toBe(true);
    expect(storage.data()).toEqual({ 'editor.vimMode': true });

    act(() => result.current.resetSetting('editor.vimMode'));
    expect(result.current.isModified('editor.vimMode')).toBe(false);
    expect(storage.data()).toEqual({});
  });

  it('writes to localStorage by default', () => {
    const { result } = renderHook(() => useSetting('editor.vimMode'), { wrapper: wrapperWith() });
    act(() => result.current[1](true));
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')).toEqual({ 'editor.vimMode': true });
  });

  it('throws a helpful error outside the provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => renderHook(() => useSettings())).toThrow(/SettingsProvider/);
    spy.mockRestore();
  });
});
