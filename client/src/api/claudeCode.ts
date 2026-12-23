const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';

export interface ClaudeCodeStatus {
  installed: boolean;
  executablePath: string | null;
  onPath?: boolean;
  version: string | null;
  authenticated: boolean;
  authMethod?: string | null;
  authDetail: string;
}

export interface ClaudeCodeTestRunResult {
  ok: boolean;
  sessionId?: string | null;
  response?: string;
  error?: string;
}

export async function fetchClaudeCodeStatus(): Promise<ClaudeCodeStatus> {
  const res = await fetch(`${API_BASE}/api/claude-code/status`);
  if (!res.ok) throw new Error(`Failed to check Claude Code CLI status (HTTP ${res.status})`);
  return res.json();
}

export async function runClaudeCodeTestRun(workspacePath?: string | null): Promise<ClaudeCodeTestRunResult> {
  const res = await fetch(`${API_BASE}/api/claude-code/test-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(workspacePath ? { workspacePath } : {}),
  });
  if (!res.ok) throw new Error(`Claude Code test run failed (HTTP ${res.status})`);
  return res.json();
}

