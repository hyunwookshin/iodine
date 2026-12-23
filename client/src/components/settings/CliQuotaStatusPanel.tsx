import { useState } from 'react';
import {
  refreshSubagentQuota,
  type CliQuotaReport,
  type CliQuotaSnapshot,
  type QuotaRiskLevel,
} from '../../api/subagentQuota';

const RISK_LABEL: Record<QuotaRiskLevel, string> = {
  healthy: 'Healthy',
  moderate: 'Moderate',
  low: 'Low',
  exhausted: 'Exhausted',
  unknown: 'Unknown',
};

function riskBadgeStyle(risk: QuotaRiskLevel): { color: string; background: string; border: string } {
  switch (risk) {
    case 'exhausted':
      return {
        color: 'var(--color-error)',
        background: 'var(--color-bg-editor)',
        border: '1px solid var(--color-error)',
      };
    case 'low':
    case 'moderate':
      return {
        color: 'var(--color-text-callout)',
        background: 'var(--color-bg-callout)',
        border: '1px solid var(--color-border-callout)',
      };
    case 'healthy':
      return {
        color: 'var(--color-accent)',
        background: 'var(--color-bg-editor)',
        border: '1px solid var(--color-accent)',
      };
    default:
      return {
        color: 'var(--color-text-secondary)',
        background: 'var(--color-bg-editor)',
        border: '1px solid var(--color-border)',
      };
  }
}

function QuotaProviderCard({
  report,
  title,
  accentColor,
  accentBg,
  accentBorder,
  testId,
}: {
  report: CliQuotaReport;
  title: string;
  accentColor: string;
  accentBg: string;
  accentBorder: string;
  testId: string;
}) {
  const badge = riskBadgeStyle(report.risk);
  return (
    <div
      data-testid={testId}
      style={{
        flex: '1 1 240px',
        padding: '8px 10px',
        borderRadius: 'var(--radius-sm, 6px)',
        background: 'var(--color-bg-sidebar)',
        border: `1px solid ${accentBorder}`,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span
          aria-hidden="true"
          style={{
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: accentColor,
            flexShrink: 0,
          }}
        />
        <span style={{ fontSize: 12, fontWeight: 600, color: accentColor }}>{title}</span>
        <span
          style={{
            marginLeft: 'auto',
            fontSize: 10,
            fontWeight: 600,
            padding: '1px 6px',
            borderRadius: 999,
            ...badge,
          }}
        >
          {RISK_LABEL[report.risk]}
          {report.minRemainingPercent !== null ? ` · ${report.minRemainingPercent}%` : ''}
        </span>
      </div>

      {report.windows.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {report.windows.map(win => (
            <div
              key={win.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                fontSize: 11,
                padding: '3px 6px',
                borderRadius: 'var(--radius-xs, 4px)',
                background: accentBg,
                color: 'var(--color-text-primary)',
              }}
            >
              <span style={{ fontWeight: 500 }}>{win.label}</span>
              <span style={{ color: 'var(--color-text-secondary)', textAlign: 'right' }}>
                {win.remainingPercent !== null ? `${win.remainingPercent}% left` : (win.status ?? '—')}
                {win.resetAt ? ` · resets ${win.resetAt}` : ''}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', lineHeight: 1.4 }}>
          {report.detail || report.summary}
        </div>
      )}
    </div>
  );
}

export function CliQuotaStatusPanel() {
  const [snapshot, setSnapshot] = useState<CliQuotaSnapshot | null>(null);
  const [loadingMode, setLoadingMode] = useState<'check' | 'probe' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleCheck = async (probeClaudeCode: boolean) => {
    setLoadingMode(probeClaudeCode ? 'probe' : 'check');
    setError(null);
    try {
      const next = await refreshSubagentQuota(probeClaudeCode);
      setSnapshot(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to check CLI quota.');
    } finally {
      setLoadingMode(null);
    }
  };

  return (
    <div
      data-testid="cli-quota-panel"
      style={{
        marginTop: 8,
        marginLeft: 20,
        maxWidth: 580,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          data-testid="check-cli-quota-btn"
          disabled={loadingMode !== null}
          onClick={() => { void handleCheck(false); }}
          style={{
            padding: '4px 10px',
            borderRadius: 'var(--radius-xs, 4px)',
            border: '1px solid var(--color-border)',
            background: 'var(--color-bg-sidebar)',
            color: 'var(--color-text-primary)',
            fontSize: 11,
            fontWeight: 600,
            cursor: loadingMode !== null ? 'wait' : 'pointer',
          }}
        >
          {loadingMode === 'check' ? 'Checking…' : 'Check Subscription Quota'}
        </button>
        <button
          type="button"
          data-testid="probe-claude-quota-btn"
          disabled={loadingMode !== null}
          onClick={() => { void handleCheck(true); }}
          title="Runs a minimal --no-session-persistence Claude Code check to capture fresh rate-limit telemetry"
          style={{
            padding: '4px 10px',
            borderRadius: 'var(--radius-xs, 4px)',
            border: '1px solid var(--color-claude-code-border)',
            background: 'var(--color-bg-sidebar)',
            color: 'var(--color-claude-code)',
            fontSize: 11,
            fontWeight: 600,
            cursor: loadingMode !== null ? 'wait' : 'pointer',
          }}
        >
          {loadingMode === 'probe' ? 'Probing Claude Code…' : 'Probe Claude Code Quota'}
        </button>
        <span style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
          Antigravity uses <code>agy usage --json</code>; Claude Code reads captured rate-limit telemetry.
        </span>
      </div>

      {error && (
        <div
          role="alert"
          style={{
            fontSize: 11,
            color: 'var(--color-error)',
            padding: '6px 8px',
            borderRadius: 'var(--radius-xs, 4px)',
            border: '1px solid var(--color-error)',
            background: 'var(--color-bg-sidebar)',
          }}
        >
          {error}
        </div>
      )}

      {snapshot && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <QuotaProviderCard
            report={snapshot.antigravity}
            title="Antigravity CLI (agy)"
            accentColor="var(--color-antigravity)"
            accentBg="var(--color-antigravity-bg)"
            accentBorder="var(--color-antigravity-border)"
            testId="quota-card-antigravity"
          />
          <QuotaProviderCard
            report={snapshot.claudeCode}
            title="Claude Code"
            accentColor="var(--color-claude-code)"
            accentBg="var(--color-claude-code-bg)"
            accentBorder="var(--color-claude-code-border)"
            testId="quota-card-claude-code"
          />
        </div>
      )}
    </div>
  );
}

