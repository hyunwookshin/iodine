const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';

export interface AntigravityStatus {
  installed: boolean;
  executablePath: string | null;
  onPath?: boolean;
  version: string | null;
  authenticated: boolean;
  authDetail: string;
}

export interface AntigravityTestRunResult {
  ok: boolean;
  conversationId?: string | null;
  response?: string;
  error?: string;
}

export async function fetchAntigravityStatus(): Promise<AntigravityStatus> {
  const res = await fetch(`${API_BASE}/api/antigravity/status`);
  if (!res.ok) throw new Error(`Failed to check Antigravity CLI status (HTTP ${res.status})`);
  return res.json();
}

export async function runAntigravityTestRun(workspacePath?: string | null): Promise<AntigravityTestRunResult> {
  const res = await fetch(`${API_BASE}/api/antigravity/test-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(workspacePath ? { workspacePath } : {}),
  });
  if (!res.ok) throw new Error(`Antigravity test run failed (HTTP ${res.status})`);
  return res.json();
}

