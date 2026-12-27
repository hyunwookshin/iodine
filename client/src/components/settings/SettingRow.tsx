import { useState, type CSSProperties } from 'react';
import { ANTIGRAVITY_MODEL_ID, CLAUDE_CODE_MODEL_ID, getSettingDefinition, useSettings, type SettingDefinition, type SettingKey, type SettingsValues } from '../../settings';
import { AntigravitySetupDialog } from './AntigravitySetupDialog';
import { ClaudeCodeSetupDialog } from './ClaudeCodeSetupDialog';
import { CliQuotaStatusPanel } from './CliQuotaStatusPanel';
import { SubagentRolesEditor } from './SubagentRolesEditor';
import type { SubagentRole } from '../../settings/subagentRoles';

const inputStyle: CSSProperties = {
  background: 'var(--color-bg-sidebar)',
  color: 'var(--color-text-primary)',
  border: '1px solid var(--color-border)',
  borderRadius: 3,
  padding: '3px 6px',
  fontSize: 13,
  minWidth: 200,
};

interface ControlProps {
  id: string;
  def: SettingDefinition;
  value: unknown;
  disabled?: boolean;
  onChange: (value: unknown) => void;
  onOpenClaudeCodeSetup?: () => void;
  onOpenAntigravitySetup?: () => void;
}

/** One renderer per setting type — add a case here when adding a new type to the schema. */
function SettingControl({ id, def, value, disabled = false, onChange, onOpenClaudeCodeSetup, onOpenAntigravitySetup }: ControlProps) {
  switch (def.type) {
    case 'roles':
      return (
        <SubagentRolesEditor
          id={id}
          roles={Array.isArray(value) ? (value as SubagentRole[]) : []}
          disabled={disabled}
          onChange={onChange}
        />
      );
    case 'boolean':
      return <input id={id} type="checkbox" disabled={disabled} checked={value === true} onChange={e => onChange(e.currentTarget.checked)} />;
    case 'number':
      return (
        <input
          id={id} type="number" style={inputStyle} disabled={disabled}
          value={Number(value)} min={def.min} max={def.max} step={def.step}
          onChange={e => { const n = e.currentTarget.valueAsNumber; if (Number.isFinite(n)) onChange(n); }}
        />
      );
    case 'string':
      return (
        <input
          id={id} type="text" style={inputStyle} disabled={disabled}
          value={String(value)} placeholder={def.placeholder}
          onChange={e => onChange(e.currentTarget.value)}
        />
      );
    case 'select':
      return (
        <select id={id} style={inputStyle} disabled={disabled} value={String(value)} onChange={e => onChange(e.currentTarget.value)}>
          {def.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      );
    case 'multiselect': {
      const selected = Array.isArray(value) ? (value as string[]) : [];
      const selectedSet = new Set(selected);
      const groups = new Map<string, typeof def.options[number][]>();
      for (const opt of def.options) {
        const g = opt.group ?? '';
        const list = groups.get(g) ?? [];
        list.push(opt);
        groups.set(g, list);
      }
      const toggle = (optValue: string, checked: boolean) => {
        if (disabled) return;
        const nextSet = new Set(selectedSet);
        if (checked) nextSet.add(optValue);
        else nextSet.delete(optValue);
        // Keep canonical option order so equality checks are deterministic.
        const next = def.options.map(o => o.value).filter(v => nextSet.has(v));
        onChange(next);
      };
      return (
        <div id={id} style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 }}>
          {Array.from(groups.entries()).map(([groupName, items]) => {
            const groupVariant = items.find(item => item.badgeVariant)?.badgeVariant;
            const groupAccent = groupVariant === 'claude-code'
              ? 'var(--color-claude-code)'
              : groupVariant === 'antigravity'
                ? 'var(--color-antigravity)'
                : undefined;
            return (
              <div key={groupName} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {groupName && (
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 11,
                      fontWeight: 600,
                      color: groupAccent ?? 'var(--color-text-secondary)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.04em',
                    }}
                  >
                    {groupAccent && (
                      <span
                        aria-hidden="true"
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: '50%',
                          background: groupAccent,
                          display: 'inline-block',
                        }}
                      />
                    )}
                    <span>{groupName}</span>
                  </div>
                )}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: groupName ? 6 : 0 }}>
                  {items.map(item => {
                    const isClaude = item.badgeVariant === 'claude-code';
                    const isAgy = item.badgeVariant === 'antigravity';
                    const isSpecial = isClaude || isAgy;
                    const colorVar = isClaude ? 'var(--color-claude-code)' : 'var(--color-antigravity)';
                    const bgVar = isClaude ? 'var(--color-claude-code-bg)' : 'var(--color-antigravity-bg)';
                    const borderVar = isClaude ? 'var(--color-claude-code-border)' : 'var(--color-antigravity-border)';
                    return (
                      <div key={item.value} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <label
                            data-claude-code-option={isClaude ? 'true' : undefined}
                            data-antigravity-option={isAgy ? 'true' : undefined}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 7,
                              fontSize: 12,
                              cursor: disabled ? 'not-allowed' : 'pointer',
                              color: 'var(--color-text-primary)',
                              ...(isSpecial ? {
                                padding: '5px 8px',
                                borderRadius: 'var(--radius-xs, 4px)',
                                background: bgVar,
                                border: `1px solid ${borderVar}`,
                                alignSelf: 'flex-start',
                              } : {}),
                            }}
                          >
                            <input
                              type="checkbox"
                              disabled={disabled}
                              checked={selectedSet.has(item.value)}
                              onChange={e => toggle(item.value, e.currentTarget.checked)}
                              style={isSpecial ? { accentColor: colorVar } : undefined}
                            />
                            {isSpecial && (
                              <span
                                aria-hidden="true"
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: '50%',
                                  background: colorVar,
                                  flexShrink: 0,
                                }}
                              />
                            )}
                            <span style={isSpecial ? { fontWeight: 600 } : undefined}>{item.label}</span>
                            {item.badge && (
                              <span
                                style={{
                                  fontSize: 10,
                                  fontWeight: 600,
                                  padding: '1px 6px',
                                  borderRadius: 'var(--radius-pill)',
                                  color: 'var(--color-bg-editor)',
                                  background: colorVar,
                                }}
                              >
                                {item.badge}
                              </span>
                            )}
                            <code style={{ fontSize: 10, color: 'var(--color-text-secondary)', opacity: 0.75 }}>{item.value}</code>
                          </label>
                          {isClaude && onOpenClaudeCodeSetup && (
                            <button
                              type="button"
                              data-testid="open-claude-code-setup"
                              onClick={onOpenClaudeCodeSetup}
                              style={{
                                padding: '4px 10px',
                                borderRadius: 'var(--radius-xs, 4px)',
                                border: '1px solid var(--color-claude-code-border)',
                                background: 'var(--color-bg-sidebar)',
                                color: 'var(--color-claude-code)',
                                fontSize: 11,
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              Setup &amp; Verify…
                            </button>
                          )}
                          {isAgy && onOpenAntigravitySetup && (
                            <button
                              type="button"
                              data-testid="open-antigravity-setup"
                              onClick={onOpenAntigravitySetup}
                              style={{
                                padding: '4px 10px',
                                borderRadius: 'var(--radius-xs, 4px)',
                                border: '1px solid var(--color-antigravity-border)',
                                background: 'var(--color-bg-sidebar)',
                                color: 'var(--color-antigravity)',
                                fontSize: 11,
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              Setup &amp; Verify…
                            </button>
                          )}
                        </div>
                        {item.note && (
                          <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', paddingLeft: isSpecial ? 4 : 20 }}>
                            {item.note}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
          {selected.length === 0 && def.emptyNote && (
            <div style={{ fontSize: 11, color: '#e7c547', fontStyle: 'italic' }}>{def.emptyNote}</div>
          )}
        </div>
      );
    }
    case 'slider': {
      const current = typeof value === 'number' && Number.isFinite(value) ? value : def.default;
      const activeStop = def.stops.find(s => s.value === current) ?? def.stops[0];
      const stopCount = def.stops.length;
      const trackInset = stopCount > 1 ? `calc(50% / ${stopCount})` : '0px';

      return (
        <div
          data-disabled={disabled ? 'true' : 'false'}
          style={{
            width: '100%',
            maxWidth: 580,
            marginTop: 4,
            opacity: disabled ? 0.45 : 1,
            filter: disabled ? 'grayscale(1)' : undefined,
          }}
        >
          <div style={{ padding: `0 ${trackInset}` }}>
            <input
              id={id}
              type="range"
              min={def.min}
              max={def.max}
              step={def.step ?? 1}
              value={current}
              disabled={disabled}
              aria-valuetext={activeStop ? `${activeStop.value} — ${activeStop.label}` : String(current)}
              onChange={e => {
                if (disabled) return;
                const n = e.currentTarget.valueAsNumber;
                if (Number.isFinite(n)) onChange(n);
              }}
              style={{
                width: '100%',
                margin: 0,
                cursor: disabled ? 'not-allowed' : 'pointer',
                accentColor: 'var(--color-accent)',
              }}
            />
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: `repeat(${stopCount}, minmax(0, 1fr))`,
              marginTop: 4,
              gap: 2,
            }}
          >
            {def.stops.map(stop => {
              const selected = stop.value === current;
              return (
                <button
                  key={stop.value}
                  type="button"
                  disabled={disabled}
                  onClick={() => { if (!disabled) onChange(stop.value); }}
                  aria-pressed={selected}
                  title={`Level ${stop.value}: ${stop.label}`}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 2,
                    padding: '4px 2px',
                    borderRadius: 'var(--radius-xs, 4px)',
                    border: selected ? '1px solid var(--color-accent)' : '1px solid transparent',
                    background: selected ? 'var(--color-bg-selected)' : 'transparent',
                    color: selected ? 'var(--color-text-active)' : 'var(--color-text-secondary)',
                    cursor: disabled ? 'not-allowed' : 'pointer',
                    fontSize: 11,
                    lineHeight: 1.2,
                  }}
                >
                  <span style={{ fontWeight: 700, fontSize: 12 }}>{stop.value}</span>
                  <span style={{ textAlign: 'center', fontWeight: selected ? 600 : 400 }}>{stop.label}</span>
                </button>
              );
            })}
          </div>

          {activeStop && (
            <div
              data-testid={`${id}-description`}
              style={{
                marginTop: 8,
                padding: '8px 10px',
                borderRadius: 'var(--radius-sm, 6px)',
                background: 'var(--color-bg-sidebar)',
                border: '1px solid var(--color-border)',
                borderLeft: '3px solid var(--color-accent)',
                fontSize: 12,
                lineHeight: 1.5,
                color: 'var(--color-text-primary)',
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 2 }}>
                Level {activeStop.value} — {activeStop.label}
              </div>
              <div style={{ color: 'var(--color-text-secondary)' }}>{activeStop.description}</div>
            </div>
          )}
        </div>
      );
    }
  }
}

const calloutStyle: CSSProperties = {
  width: '100%',
  maxWidth: 580,
  boxSizing: 'border-box',
  padding: '6px 10px',
  borderRadius: 'var(--radius-sm, 6px)',
  background: 'var(--color-bg-callout)',
  border: '1px solid var(--color-border-callout)',
  color: 'var(--color-text-callout)',
  fontSize: 12,
  lineHeight: 1.4,
};

/** True while the setting's `blockedBy` setting has the value that locks it. */
export function isSettingBlocked(settingKey: SettingKey, values: SettingsValues): boolean {
  const blocker = getSettingDefinition(settingKey).blockedBy;
  return Boolean(blocker && values[blocker.key as SettingKey] === blocker.value);
}

export function SettingRow({
  settingKey,
  workspacePath,
  onRunInTerminal,
  showBlockedNotice = false,
}: {
  settingKey: SettingKey;
  workspacePath?: string | null;
  onRunInTerminal?: (cmd: string) => void;
  /** Show the blocker's explanation and turn-off button (once per group of blocked rows). */
  showBlockedNotice?: boolean;
}) {
  const { values, setSetting, resetSetting, isModified } = useSettings();
  const [showClaudeCodeSetup, setShowClaudeCodeSetup] = useState(false);
  const [showAntigravitySetup, setShowAntigravitySetup] = useState(false);
  const def = getSettingDefinition(settingKey);
  const modified = isModified(settingKey);
  const id = `setting-${settingKey}`;
  const prerequisiteUnmet = Boolean(def.requires && values[def.requires.key as SettingKey] !== true);
  const blocked = isSettingBlocked(settingKey, values);
  const disabled = prerequisiteUnmet || blocked;
  const onChange = (value: unknown) => {
    if (disabled) return;
    setSetting(settingKey, value as SettingsValues[SettingKey]);
  };

  const enableModelInSettings = (modelId: string) => {
    const current = values['assistant.subagentModels'];
    if (!current.includes(modelId)) {
      setSetting('assistant.subagentModels', [...current, modelId]);
    }
  };

  const description = def.description && (
    <span style={{ fontSize: 12, color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>{def.description}</span>
  );

  const prerequisiteNotice = prerequisiteUnmet && !blocked && def.requires && (
    <div role="note" data-testid={`${id}-prerequisite`} style={calloutStyle}>
      {def.requires.message}
    </div>
  );

  const blockedNotice = blocked && showBlockedNotice && def.blockedBy && (
    <div role="note" data-testid={`${id}-blocked`} style={{ ...calloutStyle, display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
      <span style={{ flex: 1 }}>{def.blockedBy.message}</span>
      <button
        type="button"
        onClick={() => setSetting(def.blockedBy!.key as SettingKey, !def.blockedBy!.value as SettingsValues[SettingKey])}
        style={{
          flexShrink: 0, padding: '3px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer',
          borderRadius: 'var(--radius-pill)', border: '1px solid transparent',
          background: 'var(--tone-primary-bg)', color: 'var(--tone-primary-fg)',
        }}
      >
        {def.blockedBy.actionLabel}
      </button>
    </div>
  );

  return (
    <div
      data-setting-key={settingKey}
      data-blocked={blocked ? 'true' : undefined}
      style={{
        padding: '10px 12px',
        marginBottom: 4,
        borderLeft: `2px solid ${modified ? 'var(--color-accent, #0e639c)' : 'transparent'}`,
      }}
    >
      {blockedNotice}
      <div style={blocked ? { opacity: 0.55 } : undefined}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
        <label
          htmlFor={id}
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: disabled ? 'var(--color-text-secondary)' : undefined,
          }}
        >
          {def.label}
        </label>
        <code style={{ fontSize: 11, color: 'var(--color-text-secondary)', opacity: 0.7 }}>{settingKey}</code>
        {modified && (
          <button
            onClick={() => resetSetting(settingKey)}
            title="Reset to default"
            style={{ marginLeft: 'auto', border: 'none', background: 'none', color: 'var(--color-accent, #3794ff)', fontSize: 11, cursor: 'pointer' }}
          >
            Reset
          </button>
        )}
      </div>

      {def.type === 'boolean' ? (
        <>
          <label htmlFor={id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: disabled ? 'not-allowed' : 'pointer' }}>
            <SettingControl id={id} def={def} value={values[settingKey]} disabled={disabled} onChange={onChange} />
            {description}
          </label>
          {settingKey === 'assistant.optimizeSubscriptionUsage' && <CliQuotaStatusPanel />}
        </>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
          {description}
          {prerequisiteNotice}
          <SettingControl
            id={id}
            def={def}
            value={values[settingKey]}
            disabled={disabled}
            onChange={onChange}
            onOpenClaudeCodeSetup={settingKey === 'assistant.subagentModels' ? () => setShowClaudeCodeSetup(true) : undefined}
            onOpenAntigravitySetup={settingKey === 'assistant.subagentModels' ? () => setShowAntigravitySetup(true) : undefined}
          />
        </div>
      )}
      </div>
      {showClaudeCodeSetup && (
        <ClaudeCodeSetupDialog
          workspacePath={workspacePath}
          isEnabledInSettings={values['assistant.subagentModels'].includes(CLAUDE_CODE_MODEL_ID)}
          onEnableInSettings={() => enableModelInSettings(CLAUDE_CODE_MODEL_ID)}
          onRunInTerminal={onRunInTerminal}
          onClose={() => setShowClaudeCodeSetup(false)}
        />
      )}
      {showAntigravitySetup && (
        <AntigravitySetupDialog
          workspacePath={workspacePath}
          isEnabledInSettings={values['assistant.subagentModels'].includes(ANTIGRAVITY_MODEL_ID)}
          onEnableInSettings={() => enableModelInSettings(ANTIGRAVITY_MODEL_ID)}
          onRunInTerminal={onRunInTerminal}
          onClose={() => setShowAntigravitySetup(false)}
        />
      )}
    </div>
  );
}
