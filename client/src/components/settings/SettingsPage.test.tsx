// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsProvider, type SettingsStorage } from '../../settings';
import { SettingsPage } from './SettingsPage';

let saved: Record<string, unknown>;
let initial: Record<string, unknown>;
const storage: SettingsStorage = {
  load: () => ({ ...initial }),
  save: overrides => { saved = overrides; },
};

const renderPage = (props?: { workspacePath?: string | null; onRunInTerminal?: (cmd: string) => void }) =>
  render(<SettingsProvider storage={storage}><SettingsPage {...props} /></SettingsProvider>);
const vimCheckbox = () => screen.getByRole('checkbox', { name: /vim/i }) as HTMLInputElement;

beforeEach(() => { saved = {}; initial = {}; });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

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
    expect(checkboxes.length).toBeGreaterThanOrEqual(12);
    // Orange Claude Code & indigo Antigravity CLI options are available next to models
    const claudeOption = modelsRow.querySelector('[data-claude-code-option="true"]')!;
    expect(claudeOption).toBeTruthy();
    const agyOption = modelsRow.querySelector('[data-antigravity-option="true"]')!;
    expect(agyOption).toBeTruthy();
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

  it('guides the user through Antigravity CLI setup including off-PATH detection, agy usage, and verified test run', async () => {
    const onRunInTerminal = vi.fn();
    let statusCall = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/antigravity/status')) {
        statusCall += 1;
        const body = statusCall === 1
          ? { installed: false, executablePath: null, onPath: false, version: null, authenticated: false, authDetail: 'Not installed' }
          : { installed: true, executablePath: '/Users/me/.gemini/bin/agy', onPath: false, version: 'agy 0.9.1', authenticated: true, authDetail: 'Signed in' };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/antigravity/test-run')) {
        return new Response(
          JSON.stringify({ ok: true, conversationId: 'agy-conv-verified-1', response: 'AGY_OK' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    renderPage({ workspacePath: '/Users/me/repo', onRunInTerminal });
    fireEvent.click(screen.getByRole('button', { name: 'Assistant' }));
    fireEvent.click(screen.getByTestId('open-antigravity-setup'));

    // Step 1 shows docs guidance when not found; wait for initial probe to finish (Re-check button enabled)
    await waitFor(() => expect(screen.getByText(/Not detected on PATH or in ~\/\.gemini\/bin/i)).toBeTruthy());
    const recheckBtn = await screen.findByRole('button', { name: /Re-check/i });

    // Re-check detects ~/.gemini/bin/agy off PATH -> marks done, offers optional Add to PATH, and uses full path for `agy usage`
    fireEvent.click(recheckBtn);
    await waitFor(() => expect(screen.getByText(/Found at \/Users\/me\/\.gemini\/bin\/agy.*using it directly/i)).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Add to PATH' }));
    expect(onRunInTerminal).toHaveBeenCalledWith('/Users/me/.gemini/bin/agy install');

    fireEvent.click(screen.getByRole('button', { name: 'Check Quota' }));
    expect(onRunInTerminal).toHaveBeenCalledWith('/Users/me/.gemini/bin/agy usage');

    fireEvent.click(screen.getByTestId('agy-run-test-btn'));
    await waitFor(() => expect(screen.getByTestId('agy-test-result').textContent).toContain('AGY_OK'));
    expect(screen.getByTestId('agy-test-result').textContent).toContain('agy-conv-verified-1');
    expect(saved['assistant.subagentModels']).toContain('antigravity');
    expect(fetchMock).toHaveBeenCalled();
  });

  it('guides the user through Claude Code CLI setup from unconfigured to verified run and auto-enables it', async () => {
    const onRunInTerminal = vi.fn();
    let statusCall = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/claude-code/status')) {
        statusCall += 1;
        const body = statusCall === 1
          ? { installed: false, executablePath: null, onPath: false, version: null, authenticated: false, authMethod: null, authDetail: 'Not installed' }
          : { installed: true, executablePath: '/Users/me/.local/bin/claude', onPath: false, version: '2.1.292 (Claude Code)', authenticated: true, authMethod: 'claude.ai', authDetail: 'Signed in via claude.ai (dev@example.com, max)' };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/claude-code/test-run')) {
        return new Response(
          JSON.stringify({ ok: true, sessionId: 'cc-sess-verified-1', response: 'CLAUDE_OK' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    renderPage({ workspacePath: '/Users/me/repo', onRunInTerminal });
    fireEvent.click(screen.getByRole('button', { name: 'Assistant' }));
    fireEvent.click(screen.getByTestId('open-claude-code-setup'));

    await waitFor(() => expect(screen.getByText(/Not detected on PATH or in ~\/\.local\/bin/i)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Install in Terminal' }));
    expect(onRunInTerminal).toHaveBeenCalledWith('curl -fsSL https://claude.ai/install.sh | bash');

    const recheckBtn = await screen.findByRole('button', { name: /Re-check/i });
    fireEvent.click(recheckBtn);
    await waitFor(() => expect(screen.getByText(/Found at \/Users\/me\/\.local\/bin\/claude.*using it directly/i)).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Check Auth' }));
    // Stripping the API key keeps the check on the Claude Code login, not an inherited key.
    expect(onRunInTerminal).toHaveBeenCalledWith('env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN /Users/me/.local/bin/claude auth status --text');

    fireEvent.click(screen.getByTestId('claude-run-test-btn'));
    await waitFor(() => expect(screen.getByTestId('claude-test-result').textContent).toContain('CLAUDE_OK'));
    expect(screen.getByTestId('claude-test-result').textContent).toContain('cc-sess-verified-1');
    expect(saved['assistant.subagentModels']).toContain('claude-code');
    expect(fetchMock).toHaveBeenCalled();
  });

  it('edits subagent roles: built-ins are editable but not deletable, custom roles can be added and deleted', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Assistant' }));
    expect(screen.getByText('assistant.subagentRoles')).toBeTruthy();
    for (const id of ['code-reviewer', 'ux-reviewer', 'architecture-reviewer', 'refactoring', 'planning', 'test-writer']) {
      const card = screen.getByTestId(`subagent-role-${id}`);
      expect(card.querySelector('svg')?.getAttribute('data-role-avatar')).toBe(id);
    }

    // Expand a built-in role: it can be edited and renamed (keeping its ID) but not deleted.
    fireEvent.click(screen.getByRole('button', { name: /Code Reviewer/ }));
    expect(screen.queryByRole('button', { name: 'Delete role' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Sophistication'), { target: { value: 'basic' } });
    fireEvent.change(screen.getByLabelText('Role title'), { target: { value: 'Strict Reviewer' } });
    let roles = saved['assistant.subagentRoles'] as Array<{ id: string; sophistication: string; readOnly: boolean; title: string }>;
    expect(roles.find(r => r.id === 'code-reviewer')).toMatchObject({ title: 'Strict Reviewer', sophistication: 'basic' });
    expect(screen.getByText('built-in · edited')).toBeTruthy();

    // Add a role, rename it, and make it able to edit.
    fireEvent.click(screen.getByRole('button', { name: '+ Add role' }));
    expect(screen.getByTestId('subagent-role-new-role').querySelector('svg')?.getAttribute('data-role-avatar')).toBe('generic');
    expect(screen.getByText('A role needs a title and an instruction before the parent agent can use it.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Role title'), { target: { value: 'Timer Agent' } });
    fireEvent.change(screen.getByLabelText('Role instruction'), { target: { value: 'Track elapsed time.' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Read-only/ }));
    roles = saved['assistant.subagentRoles'] as typeof roles;
    const timer = roles.find(r => r.id === 'timer-agent');
    expect(timer).toMatchObject({ title: 'Timer Agent', readOnly: false });
    expect(roles).toHaveLength(7);

    // Reset default roles restores the built-ins and keeps the custom role.
    fireEvent.click(screen.getByRole('button', { name: 'Reset default roles' }));
    roles = saved['assistant.subagentRoles'] as typeof roles;
    expect(roles.find(r => r.id === 'code-reviewer')).toMatchObject({ title: 'Code Reviewer', sophistication: 'advanced' });
    expect(roles.some(r => r.id === 'timer-agent')).toBe(true);
    expect((screen.getByRole('button', { name: 'Reset default roles' }) as HTMLButtonElement).disabled).toBe(true);

    // The custom role's card is still open from when it was added.
    fireEvent.click(screen.getByRole('button', { name: 'Delete role' }));
    // Back to exactly the defaults, so nothing is saved and the setting reads as unmodified.
    expect(saved['assistant.subagentRoles']).toBeUndefined();
    const row = document.querySelector('[data-setting-key="assistant.subagentRoles"]') as HTMLElement;
    expect(row.querySelector('button[title="Reset to default"]')).toBeNull();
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

  it('toggles Optimize Subscription Usage and displays live Antigravity & Claude Code quota status', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/api/subagents/quota/refresh')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { probeClaudeCode?: boolean };
        return new Response(JSON.stringify({
          antigravity: {
            provider: 'antigravity',
            available: true,
            risk: 'low',
            minRemainingPercent: 18,
            summary: 'Antigravity CLI (agy): LOW (18% min remaining)',
            windows: [{ id: 'g5h', label: 'Gemini 5h', remainingPercent: 18, resetAt: '2026-12-22T23:00:00Z' }],
            source: 'live',
            checkedAt: Date.now(),
          },
          claudeCode: {
            provider: 'claude-code',
            available: true,
            risk: body.probeClaudeCode ? 'healthy' : 'unknown',
            minRemainingPercent: body.probeClaudeCode ? 82 : null,
            summary: body.probeClaudeCode
              ? 'Claude Code CLI: HEALTHY (82% min remaining)'
              : 'Claude Code CLI: UNKNOWN (no recent rate-limit telemetry yet)',
            windows: body.probeClaudeCode
              ? [{ id: '5h', label: 'five hour', remainingPercent: 82 }]
              : [],
            source: body.probeClaudeCode ? 'live' : 'unavailable',
            checkedAt: Date.now(),
            detail: body.probeClaudeCode ? undefined : 'No telemetry yet',
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Assistant' }));

    const quotaCheckbox = screen.getByRole('checkbox', { name: /optimize subscription usage/i }) as HTMLInputElement;
    expect(quotaCheckbox.checked).toBe(false);
    fireEvent.click(quotaCheckbox);
    expect(quotaCheckbox.checked).toBe(true);
    expect(saved['assistant.optimizeSubscriptionUsage']).toBe(true);

    // Check Quota Now (without probing Claude Code)
    fireEvent.click(screen.getByTestId('check-cli-quota-btn'));
    await waitFor(() => expect(screen.getByTestId('quota-card-antigravity').textContent).toContain('Low · 18%'));
    expect(screen.getByTestId('quota-card-claude-code').textContent).toContain('Unknown');

    // Probe Claude Code Quota
    fireEvent.click(screen.getByTestId('probe-claude-quota-btn'));
    await waitFor(() => expect(screen.getByTestId('quota-card-claude-code').textContent).toContain('Healthy · 82%'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('locks subagent settings while Mentor mode is on, with one notice that turns it off', () => {
    initial = { 'assistant.mentorMode': true };
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Assistant' }));
    const subagentKeys = ['assistant.subagentDelegationLevel', 'assistant.subagentMaxDepth', 'assistant.subagentMaxCount', 'assistant.subagentModels', 'assistant.optimizeSubscriptionUsage', 'assistant.subagentRoles'];
    for (const key of subagentKeys) {
      expect(document.querySelector(`[data-setting-key="${key}"]`)?.getAttribute('data-blocked')).toBe('true');
    }
    expect((document.getElementById('setting-assistant.subagentMaxDepth') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getAllByText('Subagents are unavailable while Mentor mode is on.')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Turn off Mentor mode' }));
    expect(saved['assistant.mentorMode']).toBeUndefined(); // back to the default (off)
    expect(document.querySelector('[data-blocked="true"]')).toBeNull();
    expect(screen.queryByText('Subagents are unavailable while Mentor mode is on.')).toBeNull();
    expect((document.getElementById('setting-assistant.subagentMaxDepth') as HTMLInputElement).disabled).toBe(false);
  });
});
