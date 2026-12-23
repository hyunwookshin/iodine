import type { ReactNode } from 'react';

/**
 * Avatar icons for subagent roles: a person silhouette in one color (`currentColor`), holding
 * something that hints at the role. Built-in roles have their own; any other role gets the
 * plain silhouette.
 */

/** Head and shoulders shifted left, leaving room for the role's item on the right. */
const BUST_LEFT = (
  <>
    <circle cx="8.5" cy="7.5" r="3.6" />
    <path d="M2 21c0-4.1 2.9-7.2 6.5-7.2s6.5 3.1 6.5 7.2z" />
  </>
);

const strokeProps = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

const ROLE_ITEMS: Record<string, ReactNode> = {
  // Magnifying glass
  'code-reviewer': (
    <>
      <circle cx="18" cy="8" r="3.4" {...strokeProps} />
      <path d="M20.5 10.5l2.6 2.6" {...strokeProps} strokeWidth={2.2} />
    </>
  ),
  // Eye
  'ux-reviewer': (
    <>
      <path d="M14.2 8.5c2.4-3.6 6.6-3.6 9 0-2.4 3.6-6.6 3.6-9 0z" {...strokeProps} />
      <circle cx="18.7" cy="8.5" r="1.5" />
    </>
  ),
  // Columned building
  'architecture-reviewer': (
    <>
      <path d="M14.3 7.2L18.7 3.8l4.4 3.4z" />
      <rect x="15.1" y="8" width="1.3" height="5" rx="0.4" />
      <rect x="18.05" y="8" width="1.3" height="5" rx="0.4" />
      <rect x="21" y="8" width="1.3" height="5" rx="0.4" />
      <rect x="14.3" y="13.6" width="8.8" height="1.5" rx="0.4" />
    </>
  ),
  // Circular arrows
  refactoring: (
    <>
      <path d="M15.2 7.6a3.8 3.8 0 0 1 6.9-1.1" {...strokeProps} />
      <path d="M22.4 4.2v2.6h-2.6" {...strokeProps} />
      <path d="M22.2 10.4a3.8 3.8 0 0 1-6.9 1.1" {...strokeProps} />
      <path d="M15 13.8v-2.6h2.6" {...strokeProps} />
    </>
  ),
  // Clipboard with checklist
  planning: (
    <>
      <rect x="14.6" y="4.6" width="8" height="10.4" rx="1.2" {...strokeProps} strokeWidth={1.5} />
      <rect x="16.8" y="3.4" width="3.6" height="2.4" rx="0.7" />
      <path d="M16.4 8.6l.8.8 1.4-1.6M19.6 8.8h1.4M16.4 11.9l.8.8 1.4-1.6M19.6 12.1h1.4" {...strokeProps} strokeWidth={1.2} />
    </>
  ),
  // Lab flask
  'test-writer': (
    <>
      <path d="M17.2 3.8h3M17.8 3.8v4.1l-3.1 5.7a1 1 0 0 0 .9 1.4h6a1 1 0 0 0 .9-1.4l-3.1-5.7V3.8" {...strokeProps} strokeWidth={1.5} />
      <path d="M15.9 11.4h5.6l1.4 2.6a.6.6 0 0 1-.5.9h-7.4a.6.6 0 0 1-.5-.9z" />
    </>
  ),
};

/** Centered head and shoulders for roles without their own icon. */
const BUST_CENTER = (
  <>
    <circle cx="12" cy="7.8" r="4" />
    <path d="M4 21c0-4.5 3.6-7.6 8-7.6s8 3.1 8 7.6z" />
  </>
);

export function hasBuiltInRoleAvatar(roleId: string): boolean {
  return roleId in ROLE_ITEMS;
}

export function RoleAvatar({ roleId, size = 16, title }: { roleId: string; size?: number; title?: string }) {
  const item = ROLE_ITEMS[roleId];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      data-role-avatar={item ? roleId : 'generic'}
      style={{ flexShrink: 0, display: 'block' }}
    >
      {title && <title>{title}</title>}
      {item ? (
        <>
          {BUST_LEFT}
          {item}
        </>
      ) : BUST_CENTER}
    </svg>
  );
}
