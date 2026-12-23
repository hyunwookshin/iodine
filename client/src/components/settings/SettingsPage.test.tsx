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
    expect(screen.getByText('assistant.subagentDelegationLevel')).toBeTruthy();
    expect(screen.getByText('assistant.subagentMaxDepth')).toBeTruthy();
    expect(screen.getByText('assistant.subagentMaxCount')).toBeTruthy();
    expect(screen.getByText('assistant.subagentModels')).toBeTruthy();

    // Uncheck every checked model inside assistant.subagentModels
    const modelsRow = document.querySelector('[data-setting-key="assistant.subagentModels"]')!;
    const checkboxes = Array.from(modelsRow.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    expect(checkboxes.length).toBeGreaterThanOrEqual(11);
    // Orange Claude Code option is available next to models
    const claudeOption = modelsRow.querySelector('[data-claude-code-option="true"]')!;
    expect(claudeOption).toBeTruthy();
    const claudeCheckbox = claudeOption.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(claudeCheckbox.checked).toBe(false);
    fireEvent.click(claudeCheckbox);
    expect(saved['assistant.subagentModels']).toContain('claude-code');
    fireEvent.click(claudeCheckbox);

    for (const cb of checkboxes) {
      if (cb.checked) fireEvent.click(cb);
    }
    expect(screen.getByText(/fall back to Gemini 4 Hydrogen/i)).toBeTruthy();
    expect(saved['assistant.subagentModels']).toEqual([]);
  });

  it('grays out the delegation slider with a prerequisite notice until auto-approve is enabled', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Assistant' }));

    const slider = screen.getByRole('slider', { name: /subagent delegation level/i }) as HTMLInputElement;
    const stop5 = screen.getByTitle(/Level 5:/i) as HTMLButtonElement;
    const prereq = screen.getByTestId('setting-assistant.subagentDelegationLevel-prerequisite');

    // Disabled by default while auto-approve is off
    expect(slider.disabled).toBe(true);
    expect(stop5.disabled).toBe(true);
    expect(prereq.textContent).toMatch(/Auto-approve terminal commands in all chats/i);
    expect(slider.value).toBe('3');
    expect(screen.getByTestId('setting-assistant.subagentDelegationLevel-description').textContent).toContain('Level 3');

    // Interactions while disabled do not change the setting
    fireEvent.click(stop5);
    expect(slider.value).toBe('3');
    expect(saved['assistant.subagentDelegationLevel']).toBeUndefined();

    // Enable auto-approve -> slider unlocks and prerequisite notice clears
    const autoApprove = screen.getByRole('checkbox', { name: /auto-approve terminal commands/i }) as HTMLInputElement;
    fireEvent.click(autoApprove);
    expect(slider.disabled).toBe(false);
    expect(stop5.disabled).toBe(false);
    expect(screen.queryByTestId('setting-assistant.subagentDelegationLevel-prerequisite')).toBeNull();

    // Move slider to 0 via range input
    fireEvent.change(slider, { target: { value: '0' } });
    expect(slider.value).toBe('0');
    expect(saved['assistant.subagentDelegationLevel']).toBe(0);
    expect(screen.getByTestId('setting-assistant.subagentDelegationLevel-description').textContent).toContain('Level 0');

    // Click discrete stop button 5
    fireEvent.click(stop5);
    expect(slider.value).toBe('5');
    expect(saved['assistant.subagentDelegationLevel']).toBe(5);
    expect(screen.getByTestId('setting-assistant.subagentDelegationLevel-description').textContent).toContain('Level 5');

    // Reset the delegation level returns to default (3) and clears its override
    const sliderRow = document.querySelector('[data-setting-key="assistant.subagentDelegationLevel"]')!;
    fireEvent.click(sliderRow.querySelector('button[title="Reset to default"]')!);
    expect(slider.value).toBe('3');
    expect(saved['assistant.subagentDelegationLevel']).toBeUndefined();
  });
});
