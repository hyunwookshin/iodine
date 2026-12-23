import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_ICON_NAMES,
  DEFAULT_CONVERSATION_ICON,
  normalizeConversationIcon,
  parseConversationSummaryResponse,
} from '../src/services/conversationIcons';
import { parseConversationRecord } from '../src/services/conversationStore';

describe('conversation summary icons', () => {
  it('defines 100 unique kebab-case icons including the default fallback', () => {
    expect(CONVERSATION_ICON_NAMES).toHaveLength(100);
    expect(new Set(CONVERSATION_ICON_NAMES).size).toBe(100);
    expect(CONVERSATION_ICON_NAMES).toContain(DEFAULT_CONVERSATION_ICON);
    for (const name of CONVERSATION_ICON_NAMES) {
      expect(name).toMatch(/^[a-z0-9-]+$/);
    }
  });

  it('normalizes known icons and falls back to circle-dot for unknown values', () => {
    expect(normalizeConversationIcon('bug')).toBe('bug');
    expect(normalizeConversationIcon('  Git-Branch ')).toBe('git-branch');
    expect(normalizeConversationIcon('not-a-real-icon')).toBe('circle-dot');
    expect(normalizeConversationIcon('')).toBe('circle-dot');
    expect(normalizeConversationIcon(null)).toBe('circle-dot');
  });

  it('parses JSON, fenced JSON, unknown icon fallback, and plain-text summary responses', () => {
    expect(parseConversationSummaryResponse('{"summary":"Debugging auth token refresh flow","icon":"bug"}')).toEqual({
      summary: 'Debugging auth token refresh flow',
      icon: 'bug',
    });

    expect(parseConversationSummaryResponse('```json\n{"summary": "Adding dark mode to editor.", "icon": "palette"}\n```')).toEqual({
      summary: 'Adding dark mode to editor',
      icon: 'palette',
    });

    expect(parseConversationSummaryResponse('{"summary":"Setting up database migrations","icon":"made-up-icon"}')).toEqual({
      summary: 'Setting up database migrations',
      icon: 'circle-dot',
    });

    expect(parseConversationSummaryResponse('"Explaining React reconciliation."')).toEqual({
      summary: 'Explaining React reconciliation',
      icon: 'circle-dot',
    });

    expect(parseConversationSummaryResponse('   ')).toEqual({
      summary: null,
      icon: 'circle-dot',
    });
  });

  it('validates optional icon field in parseConversationRecord', () => {
    const base = {
      id: 'conv-1',
      timestamp: 1700000000000,
      history: [{ role: 'user', content: 'hi' }],
      uiMessages: [],
      summary: 'Fix auth bug',
    };

    const valid = parseConversationRecord({ ...base, icon: 'bug' });
    expect(valid?.icon).toBe('bug');

    const empty = parseConversationRecord({ ...base, icon: '' });
    expect(empty?.icon).toBeUndefined();

    const oversized = parseConversationRecord({ ...base, icon: 'a'.repeat(65) });
    expect(oversized?.icon).toBeUndefined();

    const nonString = parseConversationRecord({ ...base, icon: 123 });
    expect(nonString?.icon).toBeUndefined();
  });
});

