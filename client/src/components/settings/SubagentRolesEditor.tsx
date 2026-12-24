import { useState, type CSSProperties } from 'react';
import { areSettingValuesEqual } from '../../settings/schema';
import { RoleAvatar } from './RoleAvatar';
import {
  DEFAULT_SUBAGENT_ROLES,
  MAX_ROLE_DESCRIPTION_LENGTH,
  MAX_ROLE_INSTRUCTION_LENGTH,
  MAX_ROLE_TITLE_LENGTH,
  MAX_SUBAGENT_ROLES,
  SUBAGENT_SOPHISTICATION_OPTIONS,
  makeRoleId,
  type SubagentRole,
  type SubagentSophistication,
} from '../../settings/subagentRoles';

const fieldStyle: CSSProperties = {
  background: 'var(--color-bg-sidebar)',
  color: 'var(--color-text-primary)',
  border: '1px solid var(--color-border)',
  borderRadius: 3,
  padding: '4px 6px',
  fontSize: 13,
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: 'inherit',
};

const labelStyle: CSSProperties = { fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)' };

const pillStyle: CSSProperties = {
  fontSize: 10,
  padding: '1px 6px',
  borderRadius: 'var(--radius-pill)',
  background: 'var(--tone-neutral-bg)',
  color: 'var(--tone-neutral-fg)',
  whiteSpace: 'nowrap',
};

const linkButtonStyle: CSSProperties = {
  border: 'none',
  background: 'none',
  color: 'var(--color-accent, #3794ff)',
  fontSize: 12,
  cursor: 'pointer',
  padding: 0,
};

const DEFAULT_ROLE_IDS = new Set(DEFAULT_SUBAGENT_ROLES.map(r => r.id));

/** Built-in roles back in their default form and order, followed by the user's own roles. */
export function resetDefaultRoles(roles: readonly SubagentRole[]): SubagentRole[] {
  return [...DEFAULT_SUBAGENT_ROLES.map(r => ({ ...r })), ...roles.filter(r => !DEFAULT_ROLE_IDS.has(r.id))];
}

/**
 * Editor for the `roles` setting type: one collapsible card per role, plus Add.
 * Built-in roles can be edited but not deleted, and keep their ID when renamed so
 * Reset default roles can find them. IDs of the user's own roles follow their title.
 */
export function SubagentRolesEditor({
  id,
  roles,
  disabled = false,
  onChange,
}: {
  id: string;
  roles: SubagentRole[];
  disabled?: boolean;
  onChange: (roles: SubagentRole[]) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const update = (index: number, patch: Partial<SubagentRole>) => {
    if (disabled) return;
    const next = roles.map((r, i) => (i === index ? { ...r, ...patch } : r));
    if (patch.title !== undefined && !DEFAULT_ROLE_IDS.has(next[index].id)) {
      const taken = new Set([...DEFAULT_ROLE_IDS, ...next.filter((_, i) => i !== index).map(r => r.id)]);
      const newId = makeRoleId(patch.title, taken);
      if (expandedId === next[index].id) setExpandedId(newId);
      next[index] = { ...next[index], id: newId };
    }
    onChange(next);
  };

  const remove = (index: number) => {
    if (disabled || DEFAULT_ROLE_IDS.has(roles[index].id)) return;
    onChange(roles.filter((_, i) => i !== index));
  };

  const defaultsChanged = !areSettingValuesEqual(
    roles.filter(r => DEFAULT_ROLE_IDS.has(r.id)),
    DEFAULT_SUBAGENT_ROLES,
  );

  const add = () => {
    if (disabled || roles.length >= MAX_SUBAGENT_ROLES) return;
    const title = 'New role';
    const role: SubagentRole = {
      id: makeRoleId(title, new Set([...DEFAULT_ROLE_IDS, ...roles.map(r => r.id)])),
      title,
      description: '',
      instruction: '',
      sophistication: 'standard',
      readOnly: true,
    };
    onChange([...roles, role]);
    setExpandedId(role.id);
  };

  return (
    <div id={id} style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', maxWidth: 580 }}>
      {roles.length === 0 && (
        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
          No roles — subagents are forked without one.
        </div>
      )}
      {roles.map((role, index) => {
        const expanded = expandedId === role.id;
        const incomplete = !role.title.trim() || !role.instruction.trim();
        const builtIn = DEFAULT_ROLE_IDS.has(role.id);
        const builtInDefault = builtIn ? DEFAULT_SUBAGENT_ROLES.find(r => r.id === role.id) : undefined;
        const modifiedBuiltIn = Boolean(builtInDefault && !areSettingValuesEqual(role, builtInDefault));
        const fieldId = `${id}-${index}`;
        return (
          <div
            key={index}
            data-testid={`subagent-role-${role.id}`}
            style={{ border: '1px solid var(--color-border)', borderRadius: 4, background: 'var(--color-bg-sidebar)' }}
          >
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpandedId(expanded ? null : role.id)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                padding: '6px 8px',
                border: 'none',
                background: 'none',
                color: 'var(--color-text-primary)',
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              <span aria-hidden="true" style={{ fontSize: 10, width: 10, color: 'var(--color-text-secondary)' }}>
                {expanded ? '▾' : '▸'}
              </span>
              <span style={{ color: 'var(--color-text-secondary)' }}>
                <RoleAvatar roleId={role.id} size={18} />
              </span>
              <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {role.title || 'Untitled role'}
              </span>
              <code style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>{role.id}</code>
              <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                {builtIn && <span style={pillStyle}>{modifiedBuiltIn ? 'built-in · edited' : 'built-in'}</span>}
                {incomplete && <span style={{ ...pillStyle, background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)' }}>incomplete</span>}
                <span style={pillStyle}>{role.readOnly ? 'read-only' : 'can edit'}</span>
                <span style={pillStyle}>{role.sophistication}</span>
              </span>
            </button>

            {expanded && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '4px 10px 10px 26px' }}>
                {incomplete && (
                  <div style={{ fontSize: 11, color: 'var(--color-text-callout)' }}>
                    A role needs a title and an instruction before the parent agent can use it.
                  </div>
                )}
                <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={labelStyle}>Title</span>
                  <input
                    aria-label="Role title"
                    style={fieldStyle}
                    disabled={disabled}
                    value={role.title}
                    maxLength={MAX_ROLE_TITLE_LENGTH}
                    onChange={e => update(index, { title: e.currentTarget.value })}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={labelStyle}>Brief description (shown to the parent agent: what it does, when to use it, when not to)</span>
                  <textarea
                    aria-label="Role brief description"
                    style={{ ...fieldStyle, resize: 'vertical' }}
                    rows={3}
                    disabled={disabled}
                    value={role.description}
                    maxLength={MAX_ROLE_DESCRIPTION_LENGTH}
                    onChange={e => update(index, { description: e.currentTarget.value })}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={labelStyle}>Role instruction (given only to the subagent)</span>
                  <textarea
                    aria-label="Role instruction"
                    style={{ ...fieldStyle, resize: 'vertical', fontFamily: 'var(--font-mono, monospace)', fontSize: 12 }}
                    rows={8}
                    disabled={disabled}
                    value={role.instruction}
                    maxLength={MAX_ROLE_INSTRUCTION_LENGTH}
                    onChange={e => update(index, { instruction: e.currentTarget.value })}
                  />
                </label>
                <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }} htmlFor={`${fieldId}-soph`}>
                    <span style={labelStyle}>Sophistication</span>
                    <select
                      id={`${fieldId}-soph`}
                      style={{ ...fieldStyle, width: 'auto' }}
                      disabled={disabled}
                      value={role.sophistication}
                      title={SUBAGENT_SOPHISTICATION_OPTIONS.find(o => o.value === role.sophistication)?.description}
                      onChange={e => update(index, { sophistication: e.currentTarget.value as SubagentSophistication })}
                    >
                      {SUBAGENT_SOPHISTICATION_OPTIONS.map(o => (
                        <option key={o.value} value={o.value} title={o.description}>{o.label}</option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, paddingBottom: 4 }}>
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={role.readOnly}
                      onChange={e => update(index, { readOnly: e.currentTarget.checked })}
                    />
                    Read-only (no file edits or git writes)
                  </label>
                  {!builtIn && (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => remove(index)}
                      style={{ ...linkButtonStyle, marginLeft: 'auto', paddingBottom: 4, color: 'var(--color-error, #f14c4c)' }}
                    >
                      Delete role
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <button
          type="button"
          onClick={add}
          disabled={disabled || roles.length >= MAX_SUBAGENT_ROLES}
          style={linkButtonStyle}
        >
          + Add role
        </button>
        {roles.length >= MAX_SUBAGENT_ROLES && (
          <span style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginLeft: 8 }}>
            Up to {MAX_SUBAGENT_ROLES} roles.
          </span>
        )}
        <button
          type="button"
          onClick={() => { if (!disabled) onChange(resetDefaultRoles(roles)); }}
          disabled={disabled || !defaultsChanged}
          title="Restore the built-in roles to their defaults. Roles you added are kept."
          style={{ ...linkButtonStyle, marginLeft: 'auto', opacity: defaultsChanged ? 1 : 0.5, cursor: defaultsChanged ? 'pointer' : 'default' }}
        >
          Reset default roles
        </button>
      </div>
    </div>
  );
}
