export type QuotaRiskLevel = 'healthy' | 'moderate' | 'low' | 'exhausted' | 'unknown';
export type QuotaProvider = 'antigravity' | 'claude-code';

export interface QuotaWindow {
  id: string;
  label: string;
  remainingPercent: number | null;
  status?: string;
  resetAt?: string;
}

export interface CliQuotaReport {
  provider: QuotaProvider;
  available: boolean;
  risk: QuotaRiskLevel;
  minRemainingPercent: number | null;
  summary: string;
  windows: QuotaWindow[];
  source: 'live' | 'cache' | 'telemetry' | 'unavailable';
  checkedAt: number;
  detail?: string;
}

export interface CliQuotaSnapshot {
  antigravity: CliQuotaReport;
  claudeCode: CliQuotaReport;
}

export async function fetchSubagentQuota(): Promise<CliQuotaSnapshot> {
  const res = await fetch('/api/subagents/quota');
  if (!res.ok) {
    throw new Error(`Failed to fetch CLI quota (HTTP ${res.status})`);
  }
  return res.json() as Promise<CliQuotaSnapshot>;
}

export async function refreshSubagentQuota(probeClaudeCode = false): Promise<CliQuotaSnapshot> {
  const res = await fetch('/api/subagents/quota/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ probeClaudeCode }),
  });
  if (!res.ok) {
    throw new Error(`Failed to refresh CLI quota (HTTP ${res.status})`);
  }
  return res.json() as Promise<CliQuotaSnapshot>;
}

