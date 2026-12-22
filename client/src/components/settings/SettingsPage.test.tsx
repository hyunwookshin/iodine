// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SettingsProvider, type SettingsStorage } from '../../settings';
import { SettingsPage } from './SettingsPage';

let saved: Record<string, unknown>;
const storage: SettingsStorage = {
  load: () => ({}),
  save: overrides => { saved = overrides; },
};

const renderPage = () => render(<SettingsProvider storage={storage}><SettingsPage /></SettingsProvider>);
const vimCheckbox = () => screen.getByRole('checkbox', { name: /vim/i }) as HTMLInputElement;

beforeEach(() => { saved = {}; });
afterEach(cleanup);

describe('SettingsPage', () => {
  it('renders sections and settings from the schema', () => {
    renderPage();
    expect(screen.getByRole('heading', { name: 'Editor' })).toBeTruthy();
    expect(screen.getByText('editor.vimMode')).toBeTruthy();
    expect(vimCheckbox().checked).toBe(false);
  });

  it('toggles a boolean setting and offers a reset', () => {
    renderPage();
    fireEvent.click(vimCheckbox());
    expect(vimCheckbox().checked).toBe(true);
    expect(saved).toEqual({ 'editor.vimMode': true });

    fireEvent.click(screen.getByTitle('Reset to default'));
    expect(vimCheckbox().checked).toBe(false);
    expect(saved).toEqual({});
  });

  it('filters settings by search query', () => {
    renderPage();
    const search = screen.getByPlaceholderText('Search settings');
    fireEvent.change(search, { target: { value: 'vim' } });
    expect(screen.getByText('Search results (1)')).toBeTruthy();

    fireEvent.change(search, { target: { value: 'zzz-nothing' } });
    expect(screen.getByText('No settings found.')).toBeTruthy();
  });

  it('renders subagent settings with all root models and shows fallback note when none checked', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Assistant' }));
    expect(screen.getByText('assistant.subagentMaxDepth')).toBeTruthy();
    expect(screen.getByText('assistant.subagentMaxCount')).toBeTruthy();
    expect(screen.getByText('assistant.subagentModels')).toBeTruthy();

    // Uncheck every checked model inside assistant.subagentModels
    const modelsRow = document.querySelector('[data-setting-key="assistant.subagentModels"]')!;
    const checkboxes = Array.from(modelsRow.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    expect(checkboxes.length).toBeGreaterThanOrEqual(10);
    for (const cb of checkboxes) {
      if (cb.checked) fireEvent.click(cb);
    }
    expect(screen.getByText(/fall back to Gemini 4 Hydrogen/i)).toBeTruthy();
    expect(saved['assistant.subagentModels']).toEqual([]);
  });
});
