export const DEFAULT_CONVERSATION_ICON = 'circle-dot' as const;

/**
 * Curated 100-icon kebab-case allowlist matching Lucide icons rendered in
 * `client/src/components/right/ConversationIcon.tsx`.
 */
export const CONVERSATION_ICON_NAMES = [
  // Core / general
  'circle-dot',
  'sparkles',
  'lightbulb',
  'compass',
  'target',
  'flag',
  'bookmark',
  'tag',
  'star',
  'zap',
  // Coding, debugging & fixes
  'code',
  'file-code',
  'braces',
  'bug',
  'wrench',
  'hammer',
  'wand-sparkles',
  'scissors',
  'diff',
  'binary',
  'regex',
  'variable',
  'square-code',
  'puzzle',
  // Terminal, CLI & DevOps
  'terminal',
  'command',
  'server',
  'cloud',
  'container',
  'box',
  'package',
  'rocket',
  'ship',
  'workflow',
  'cog',
  'settings',
  // Git & version control
  'git-branch',
  'git-commit-horizontal',
  'git-merge',
  'git-pull-request',
  'history',
  'archive',
  // Data, databases & APIs
  'database',
  'table',
  'hard-drive',
  'webhook',
  'globe',
  'network',
  'wifi',
  'radio',
  'cable',
  'plug',
  // Architecture, performance & system
  'cpu',
  'memory-stick',
  'layers',
  'layout-grid',
  'component',
  'gauge',
  'activity',
  'flame',
  'timer',
  'clock',
  // Security, auth & privacy
  'shield',
  'shield-alert',
  'shield-check',
  'lock',
  'key-round',
  'fingerprint',
  'eye',
  'eye-off',
  // Testing, quality & diagnostics
  'flask-conical',
  'test-tube',
  'check-circle-2',
  'alert-triangle',
  'stethoscope',
  'microscope',
  'search',
  'scan-search',
  // UI, design & media
  'palette',
  'paintbrush',
  'sun-moon',
  'layout-dashboard',
  'panel-left',
  'sliders-horizontal',
  'image',
  'mic',
  'volume-2',
  'video',
  // Files, docs, learning & AI
  'file-text',
  'folder',
  'folder-tree',
  'book-open',
  'graduation-cap',
  'notebook-pen',
  'list-checks',
  'clipboard-list',
  'bot',
  'brain',
  'message-square',
  'bar-chart-3',
] as const;

export type ConversationIconName = (typeof CONVERSATION_ICON_NAMES)[number];

export const CONVERSATION_ICON_SET = new Set<string>(CONVERSATION_ICON_NAMES);

export function normalizeConversationIcon(value: unknown): ConversationIconName {
  if (typeof value !== 'string') return DEFAULT_CONVERSATION_ICON;
  const normalized = value.trim().toLowerCase();
  return CONVERSATION_ICON_SET.has(normalized)
    ? (normalized as ConversationIconName)
    : DEFAULT_CONVERSATION_ICON;
}

function cleanSummaryText(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[.!?]+$/g, '')
    .trim();
}

/**
 * Parses a model's JSON `{"summary": "...", "icon": "..."}` response,
 * tolerating markdown code fences or plain-text fallbacks.
 */
export function parseConversationSummaryResponse(raw: string): {
  summary: string | null;
  icon: ConversationIconName;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { summary: null, icon: DEFAULT_CONVERSATION_ICON };

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryParseJson = (text: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  let obj = tryParseJson(unfenced);
  if (!obj) {
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start !== -1 && end > start) {
      obj = tryParseJson(unfenced.slice(start, end + 1));
    }
  }

  if (obj) {
    const summary = typeof obj.summary === 'string' ? cleanSummaryText(obj.summary) : '';
    const icon = normalizeConversationIcon(obj.icon);
    return { summary: summary || null, icon };
  }

  // Plain-text fallback when a model doesn't emit JSON.
  const firstLine = unfenced.split(/\r?\n/)[0] ?? '';
  const summary = cleanSummaryText(firstLine);
  return { summary: summary || null, icon: DEFAULT_CONVERSATION_ICON };
}

