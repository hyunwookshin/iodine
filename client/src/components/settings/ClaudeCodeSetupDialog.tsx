import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import {
  fetchClaudeCodeStatus,
  runClaudeCodeTestRun,
  type ClaudeCodeStatus,
  type ClaudeCodeTestRunResult,
} from '../../api/claudeCode';
import { claudeWithoutApiKey } from '../../utils/claudeCli';

const INSTALL_DOCS_URL = 'https://docs.anthropic.com/en/docs/claude-code/setup';
const INSTALL_NATIVE_CMD = 'curl -fsSL https://claude.ai/install.sh | bash';

function shellQuoteIfNeeded(binPath: string): string {
  return /^[A-Za-z0-9_./~-]+$/.test(binPath) ? binPath : `'${binPath.replace(/'/g, "'\\''")}'`;
}

interface ClaudeCodeSetupDialogProps {
  workspacePath?: string | null;
  isEnabledInSettings: boolean;
  onEnableInSettings: () => void;
  onRunInTerminal?: (command: string) => void;
  onClose: () => void;
}

function CommandRow({
  label,
  command,
  copiedKey,
  onCopy,
  onRunInTerminal,
  runLabel = 'Run in Terminal',
}: {
  label?: string;
  command: string;
  copiedKey: string | null;
  onCopy: (text: string, key: string) => void;
  onRunInTerminal?: (command: string) => void;
  runLabel?: string;
}) {
  const key = label ? `${label}:${command}` : command;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      {label && <div style={{ fontSize: 10, color: 'var(--color-text-secondary)', fontWeight: 600 }}>{label}</div>}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <code
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            padding: '5px 8px',
            borderRadius: 'var(--radius-xs, 4px)',
            background: 'var(--color-bg-editor)',
            border: '1px solid var(--color-border)',
            fontSize: 11,
            color: 'var(--color-text-primary)',
            userSelect: 'all',
          }}
          title={command}
        >
          {command}
        </code>
        <button
          type="button"
          onClick={() => onCopy(command, key)}
          style={{
            padding: '4px 8px',
            borderRadius: 'var(--radius-xs, 4px)',
            border: '1px solid var(--color-border)',
            background: 'var(--color-bg-sidebar)',
            color: 'var(--color-text-primary)',
            fontSize: 11,
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          {copiedKey === key ? 'Copied!' : 'Copy'}
        </button>
        {onRunInTerminal && (
          <button
            type="button"
            onClick={() => onRunInTerminal(command)}
            style={{
              padding: '4px 9px',
              borderRadius: 'var(--radius-xs, 4px)',
              border: '1px solid var(--color-claude-code-border)',
              background: 'var(--color-claude-code-bg)',
              color: 'var(--color-claude-code)',
              fontSize: 11,
              fontWeight: 600,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            {runLabel}
          </button>
        )}
      </div>
    </div>
  );
}

export function ClaudeCodeSetupDialog({
  workspacePath,
  isEnabledInSettings,
  onEnableInSettings,
  onRunInTerminal,
  onClose,
}: ClaudeCodeSetupDialogProps) {
  const [status, setStatus] = useState<ClaudeCodeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ClaudeCodeTestRunResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    setLoading(true);
    setProbeError(null);
    try {
      const next = await fetchClaudeCodeStatus();
      setStatus(next);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : 'Failed to check Claude Code CLI status.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    const onFocus = () => {
      if (!testing) void refreshStatus();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshStatus, testing]);

  const handleCopy = (text: string, key: string) => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch { /* ignore */ }
        document.body.removeChild(ta);
      }
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(curr => (curr === key ? null : curr)), 1800);
    })();
  };

  const handleTestRun = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await runClaudeCodeTestRun(workspacePath);
      setTestResult(res);
      if (res.ok && !isEnabledInSettings) {
        onEnableInSettings();
      }
      await refreshStatus();
    } catch (err) {
      setTestResult({
        ok: false,
        error: err instanceof Error ? err.message : 'Test run failed.',
      });
    } finally {
      setTesting(false);
    }
  };

  const step1Done = Boolean(status?.installed);
  const step2Done = Boolean(status?.installed && status?.authenticated);
  const step3Done = Boolean(testResult?.ok);
  // Every command runs with the API key stripped so it uses the Claude Code login (see claudeWithoutApiKey).
  const claudeBin = claudeWithoutApiKey(status?.installed && status.executablePath && status.onPath === false
    ? shellQuoteIfNeeded(status.executablePath)
    : 'claude');
  const loginCmd = `${claudeBin} auth login`;
  const switchAccountCmd = `${claudeBin} auth logout && ${claudeBin} auth login`;
  const checkAuthCmd = `${claudeBin} auth status --text`;
  const doctorCmd = `${claudeBin} doctor`;
  const diagnosticCmd = `echo "Reply with exactly: CLAUDE_OK" | ${claudeBin} -p --output-format stream-json --verbose --dangerously-skip-permissions`;

  const badgeStyle = (done: boolean, active: boolean): CSSProperties => ({
    width: 20,
    height: 20,
    borderRadius: '50%',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 11,
    fontWeight: 700,
    flexShrink: 0,
    background: done
      ? '#4ec9b024'
      : active
        ? 'var(--color-claude-code-bg)'
        : 'var(--color-bg-subtle)',
    border: `1px solid ${done ? '#4ec9b0' : active ? 'var(--color-claude-code)' : 'var(--color-border)'}`,
    color: done ? '#4ec9b0' : active ? 'var(--color-claude-code)' : 'var(--color-text-secondary)',
  });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Claude Code CLI Setup"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(0, 0, 0, 0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          width: '100%',
          maxWidth: 600,
          maxHeight: '90vh',
          overflowY: 'auto',
          background: 'var(--color-bg-panel)',
          border: '1px solid var(--color-claude-code-border)',
          borderTop: '3px solid var(--color-claude-code)',
          borderRadius: 'var(--radius-lg, 12px)',
          boxShadow: 'var(--shadow-lg)',
          padding: '16px 18px',
          color: 'var(--color-text-primary)',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 8px',
                borderRadius: 999,
                fontSize: 11,
                fontWeight: 700,
                background: 'var(--color-claude-code-bg)',
                border: '1px solid var(--color-claude-code-border)',
                color: 'var(--color-claude-code)',
              }}
            >
              <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--color-claude-code)' }} />
              Claude Code
            </span>
            <span style={{ fontSize: 14, fontWeight: 600 }}>Setup &amp; Verify</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={() => void refreshStatus()}
              disabled={loading}
              style={{
                padding: '3px 9px',
                borderRadius: 'var(--radius-xs, 4px)',
                border: '1px solid var(--color-border)',
                background: 'var(--color-bg-sidebar)',
                color: 'var(--color-text-primary)',
                fontSize: 11,
                cursor: loading ? 'default' : 'pointer',
              }}
            >
              {loading ? 'Checking…' : '↻ Re-check'}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close setup dialog"
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--color-text-secondary)',
                cursor: 'pointer',
                fontSize: 15,
                padding: '2px 6px',
                lineHeight: 1,
              }}
            >
              ✕
            </button>
          </div>
        </div>

        {probeError && (
          <div role="alert" style={{ padding: '7px 10px', borderRadius: 6, background: '#f4877114', border: '1px solid #f4877160', color: 'var(--color-error)', fontSize: 12 }}>
            {probeError}
          </div>
        )}

        {/* Step 1: Install / detect claude */}
        <div
          data-testid="claude-setup-step-1"
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius-md, 8px)',
            background: 'var(--color-bg-sidebar)',
            border: '1px solid var(--color-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={badgeStyle(step1Done, !step1Done)}>{step1Done ? '✓' : '1'}</span>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Install Claude Code CLI (<code>claude</code>)</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                {step1Done
                  ? status?.onPath === false
                    ? `Found at ${status.executablePath}${status.version ? ` (${status.version})` : ''} — using it directly (not on your shell PATH yet).`
                    : `Installed at ${status?.executablePath}${status?.version ? ` (${status.version})` : ''}.`
                  : 'Not detected on PATH or in ~/.local/bin. Install Claude Code CLI, then click Re-check.'}
              </div>
            </div>
          </div>
          {!step1Done && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 28 }}>
              <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                See official installation docs at{' '}
                <a
                  href={INSTALL_DOCS_URL}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: 'var(--color-claude-code)', textDecoration: 'underline' }}
                >
                  {INSTALL_DOCS_URL}
                </a>
                , or install directly from your terminal:
              </div>
              <CommandRow
                label="Official native installer (macOS / Linux)"
                command={INSTALL_NATIVE_CMD}
                copiedKey={copiedKey}
                onCopy={handleCopy}
                onRunInTerminal={onRunInTerminal}
                runLabel="Install in Terminal"
              />
            </div>
          )}
        </div>

        {/* Step 2: Sign in with Claude account */}
        <div
          data-testid="claude-setup-step-2"
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius-md, 8px)',
            background: 'var(--color-bg-sidebar)',
            border: '1px solid var(--color-border)',
            opacity: step1Done ? 1 : 0.65,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={badgeStyle(step2Done, step1Done && !step2Done)}>{step2Done ? '✓' : '2'}</span>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Sign in with your Claude account</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                {step2Done
                  ? status?.authDetail || 'Signed in to Claude Code.'
                  : 'Sign in with your Claude Pro/Max/Team subscription. Iodine strips ANTHROPIC_API_KEY so headless runs use your Claude Code login quota instead of API billing.'}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 28 }}>
            <CommandRow
              label={step2Done ? 'Switch Claude account' : 'Sign in via browser OAuth'}
              command={step2Done ? switchAccountCmd : loginCmd}
              copiedKey={copiedKey}
              onCopy={handleCopy}
              onRunInTerminal={onRunInTerminal}
              runLabel={step2Done ? 'Switch in Terminal' : 'Sign in in Terminal'}
            />
            <CommandRow
              label="Inspect active auth & install health"
              command={step2Done ? checkAuthCmd : doctorCmd}
              copiedKey={copiedKey}
              onCopy={handleCopy}
              onRunInTerminal={onRunInTerminal}
              runLabel={step2Done ? 'Check Auth' : 'Run Doctor'}
            />
          </div>
        </div>

        {/* Step 3: Verify headless run */}
        <div
          data-testid="claude-setup-step-3"
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius-md, 8px)',
            background: 'var(--color-bg-sidebar)',
            border: '1px solid var(--color-border)',
            opacity: step2Done ? 1 : 0.65,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={badgeStyle(step3Done, step2Done && !step3Done)}>{step3Done ? '✓' : '3'}</span>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Verify headless run &amp; enable</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                Runs a quick read-only prompt (<code>CLAUDE_OK</code>) through headless <code>claude -p --output-format stream-json</code> and verifies session ID capture.
              </div>
            </div>
            <button
              type="button"
              data-testid="claude-run-test-btn"
              onClick={() => void handleTestRun()}
              disabled={!step1Done || testing}
              style={{
                padding: '6px 12px',
                borderRadius: 'var(--radius-sm, 6px)',
                border: '1px solid var(--color-claude-code-border)',
                background: step1Done && !testing ? 'var(--color-claude-code)' : 'var(--color-bg-subtle)',
                color: step1Done && !testing ? '#ffffff' : 'var(--color-text-secondary)',
                fontSize: 12,
                fontWeight: 600,
                cursor: !step1Done || testing ? 'not-allowed' : 'pointer',
                flexShrink: 0,
              }}
            >
              {testing ? 'Running…' : 'Run Test Prompt'}
            </button>
          </div>

          {testResult && (
            <div
              data-testid="claude-test-result"
              style={{
                marginLeft: 28,
                padding: '8px 10px',
                borderRadius: 6,
                fontSize: 12,
                background: testResult.ok ? 'rgba(78,201,176,0.1)' : '#f4877114',
                border: `1px solid ${testResult.ok ? 'rgba(78,201,176,0.4)' : '#f4877160'}`,
                color: testResult.ok ? 'var(--color-text-primary)' : 'var(--color-error)',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
            >
              {testResult.ok ? (
                <>
                  <div style={{ fontWeight: 600, color: '#4ec9b0' }}>✓ Headless <code>claude</code> run succeeded!</div>
                  <div>Response: <code>{testResult.response}</code></div>
                  {testResult.sessionId && (
                    <div>Captured session ID: <code>{testResult.sessionId}</code></div>
                  )}
                  <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                    Claude Code is now enabled in Allowed subagent models. Remember to also enable terminal auto-approval to fork subagents.
                  </div>
                </>
              ) : (
                <>
                  <div style={{ fontWeight: 600 }}>Test run failed</div>
                  <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{testResult.error}</div>
                  <CommandRow
                    label="Manual diagnostic command (copy & run in terminal)"
                    command={diagnosticCmd}
                    copiedKey={copiedKey}
                    onCopy={handleCopy}
                    onRunInTerminal={onRunInTerminal}
                  />
                </>
              )}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 2 }}>
          <span style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
            Later, click <strong>GET ID</strong> on any Claude Code subagent to resume or audit it in Claude Code console.
          </span>
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: '6px 12px',
              borderRadius: 'var(--radius-sm, 6px)',
              border: '1px solid var(--color-border)',
              background: 'none',
              color: 'var(--color-text-primary)',
              fontSize: 12,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

