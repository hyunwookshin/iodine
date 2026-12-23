import { useCallback, useEffect, useState } from 'react';
import {
  fetchAntigravityStatus,
  runAntigravityTestRun,
  type AntigravityStatus,
  type AntigravityTestRunResult,
} from '../../api/antigravity';

const INSTALL_DOCS_URL = 'https://antigravity.google/docs/cli';
const INSTALL_PATH_HINT_CMD = '~/.gemini/bin/agy install';

function shellQuoteIfNeeded(binPath: string): string {
  return /^[A-Za-z0-9_./~-]+$/.test(binPath) ? binPath : `'${binPath.replace(/'/g, "'\\''")}'`;
}

interface AntigravitySetupDialogProps {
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
              border: '1px solid var(--color-antigravity-border)',
              background: 'var(--color-antigravity-bg)',
              color: 'var(--color-antigravity)',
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

export function AntigravitySetupDialog({
  workspacePath,
  isEnabledInSettings,
  onEnableInSettings,
  onRunInTerminal,
  onClose,
}: AntigravitySetupDialogProps) {
  const [status, setStatus] = useState<AntigravityStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AntigravityTestRunResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    setLoading(true);
    setProbeError(null);
    try {
      const next = await fetchAntigravityStatus();
      setStatus(next);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : 'Failed to check Antigravity CLI status.');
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

  // Re-check status automatically when returning from browser OAuth or terminal install.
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
      const res = await runAntigravityTestRun(workspacePath);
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
  const agyBin = status?.installed && status.executablePath && status.onPath === false
    ? shellQuoteIfNeeded(status.executablePath)
    : 'agy';
  const loginCmd = `${agyBin} login`;
  const switchAccountCmd = `${agyBin} logout && ${agyBin} login`;
  const checkQuotaCmd = `${agyBin} usage`;
  const addToPathCmd = `${agyBin} install`;
  const diagnosticCmd = `${agyBin} -p "Reply with exactly: AGY_OK" --output-format stream-json --dangerously-skip-permissions`;

  const badgeStyle = (done: boolean, active: boolean): React.CSSProperties => ({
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
        ? 'var(--color-antigravity-bg)'
        : 'var(--color-bg-subtle)',
    border: `1px solid ${done ? '#4ec9b0' : active ? 'var(--color-antigravity)' : 'var(--color-border)'}`,
    color: done ? '#4ec9b0' : active ? 'var(--color-antigravity)' : 'var(--color-text-secondary)',
  });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Antigravity CLI Setup"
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
          border: '1px solid var(--color-antigravity-border)',
          borderTop: '3px solid var(--color-antigravity)',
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
                background: 'var(--color-antigravity-bg)',
                border: '1px solid var(--color-antigravity-border)',
                color: 'var(--color-antigravity)',
              }}
            >
              <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--color-antigravity)' }} />
              Antigravity CLI
            </span>
            <span style={{ fontSize: 14, fontWeight: 600 }}>Setup & Verify</span>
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

        {/* Step 1: Install / detect agy */}
        <div
          data-testid="agy-setup-step-1"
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
              <div style={{ fontSize: 13, fontWeight: 600 }}>Install Antigravity CLI (<code>agy</code>)</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                {step1Done
                  ? status?.onPath === false
                    ? `Found at ${status.executablePath}${status.version ? ` (${status.version})` : ''} — using it directly (not on your shell PATH yet).`
                    : `Installed at ${status?.executablePath}${status?.version ? ` (${status.version})` : ''}.`
                  : 'Not detected on PATH or in ~/.gemini/bin. Install the Antigravity CLI from Google Antigravity, then click Re-check.'}
              </div>
            </div>
          </div>
          {step1Done && status?.onPath === false && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 28 }}>
              <CommandRow
                label="Optional: add agy to your shell PATH (for running agy in external terminals)"
                command={addToPathCmd}
                copiedKey={copiedKey}
                onCopy={handleCopy}
                onRunInTerminal={onRunInTerminal}
                runLabel="Add to PATH"
              />
            </div>
          )}
          {!step1Done && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 28 }}>
              <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                Follow the official Antigravity CLI installation instructions at{' '}
                <a
                  href={INSTALL_DOCS_URL}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: 'var(--color-antigravity)', textDecoration: 'underline' }}
                >
                  {INSTALL_DOCS_URL}
                </a>
                . If Antigravity already placed the binary in <code>~/.gemini/bin/agy</code>, you can also run:
              </div>
              <CommandRow
                label="Configure PATH for existing ~/.gemini/bin/agy"
                command={INSTALL_PATH_HINT_CMD}
                copiedKey={copiedKey}
                onCopy={handleCopy}
                onRunInTerminal={onRunInTerminal}
                runLabel="Run in Terminal"
              />
            </div>
          )}
        </div>

        {/* Step 2: Sign in with desired Google account */}
        <div
          data-testid="agy-setup-step-2"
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
              <div style={{ fontSize: 13, fontWeight: 600 }}>Sign in with your high-quota Google Account</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                {step2Done
                  ? status?.authDetail || 'Signed in to Antigravity CLI.'
                  : 'Pick the Google account that has your generous Antigravity quota. Iodine strips GEMINI_API_KEY so headless runs use this login instead of API billing.'}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 28 }}>
            <CommandRow
              label={step2Done ? 'Switch Google account' : 'Sign in via browser OAuth'}
              command={step2Done ? switchAccountCmd : loginCmd}
              copiedKey={copiedKey}
              onCopy={handleCopy}
              onRunInTerminal={onRunInTerminal}
              runLabel={step2Done ? 'Switch in Terminal' : 'Sign in in Terminal'}
            />
            <CommandRow
              label="Check active account quota directly"
              command={checkQuotaCmd}
              copiedKey={copiedKey}
              onCopy={handleCopy}
              onRunInTerminal={onRunInTerminal}
              runLabel="Check Quota"
            />
          </div>
        </div>

        {/* Step 3: Verify headless run */}
        <div
          data-testid="agy-setup-step-3"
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
              <div style={{ fontSize: 13, fontWeight: 600 }}>Verify headless run & enable</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                Runs a quick read-only prompt (`AGY_OK`) through `agy --output-format stream-json` and verifies session ID capture.
              </div>
            </div>
            <button
              type="button"
              data-testid="agy-run-test-btn"
              onClick={() => void handleTestRun()}
              disabled={!step1Done || testing}
              style={{
                padding: '6px 12px',
                borderRadius: 'var(--radius-sm, 6px)',
                border: '1px solid var(--color-antigravity-border)',
                background: step1Done && !testing ? 'var(--color-antigravity)' : 'var(--color-bg-subtle)',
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
              data-testid="agy-test-result"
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
                  <div style={{ fontWeight: 600, color: '#4ec9b0' }}>✓ Headless `agy` run succeeded!</div>
                  <div>Response: <code>{testResult.response}</code></div>
                  {testResult.conversationId && (
                    <div>Captured conversation ID: <code>{testResult.conversationId}</code></div>
                  )}
                  <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                    Antigravity CLI is now enabled in Allowed subagent models. Remember to also enable terminal auto-approval to fork subagents.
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
            Later, click <strong>GET ID</strong> on any Antigravity subagent to audit or chat interactively in <code>agy</code> terminal.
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

