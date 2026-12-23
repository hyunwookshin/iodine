import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface ClaudeCodeStatus {
  installed: boolean;
  executablePath: string | null;
  onPath: boolean;
  version: string | null;
  authenticated: boolean;
  authMethod: string | null;
  authDetail: string;
}

const COMMON_BIN_DIRS = [
  () => path.join(os.homedir(), '.local', 'bin'),
  () => path.join(os.homedir(), '.claude', 'local'),
  () => '/opt/homebrew/bin',
  () => '/usr/local/bin',
  () => path.join(os.homedir(), 'bin'),
];

/**
 * Sanitizes the child environment for headless `claude` invocations:
 * - Deletes `CLAUDECODE` / `CLAUDE_CODE_ENTRYPOINT` so Claude Code doesn't refuse nested launches.
 * - Deletes `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` so Claude Code uses the user's logged-in
 *   Claude subscription quota instead of API billing.
 * - Appends common install directories (such as `~/.local/bin`) to `PATH`.
 */
export function buildSanitizedClaudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;

  const sep = process.platform === 'win32' ? ';' : ':';
  const existing = (env.PATH ?? '').split(sep).filter(Boolean);
  const additions = COMMON_BIN_DIRS.map(fn => fn()).filter(dir => !existing.includes(dir));
  if (additions.length > 0) {
    env.PATH = [...existing, ...additions].join(sep);
  }
  return env;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the `claude` executable on PATH or common install locations
 * (`~/.local/bin/claude`, `~/.claude/local/claude`, `/opt/homebrew/bin/claude`, `/usr/local/bin/claude`).
 */
export function resolveClaudeExecutable(override?: string): string | null {
  const candidateOverride = override?.trim() || process.env.IODINE_CLAUDE_BIN?.trim();
  if (candidateOverride) {
    if (path.isAbsolute(candidateOverride) || candidateOverride.includes(path.sep)) {
      return isExecutableFile(candidateOverride) ? candidateOverride : null;
    }
    return candidateOverride;
  }

  const binName = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const sep = process.platform === 'win32' ? ';' : ':';
  const searchDirs = [
    ...(process.env.PATH ?? '').split(sep).filter(Boolean),
    ...COMMON_BIN_DIRS.map(fn => fn()),
  ];

  const seen = new Set<string>();
  for (const dir of searchDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const full = path.join(dir, binName);
    if (isExecutableFile(full)) return full;
  }
  return null;
}

export function isClaudeExecutableOnPath(executablePath: string): boolean {
  if (!path.isAbsolute(executablePath)) return true;
  const sep = process.platform === 'win32' ? ';' : ':';
  const pathDirs = (process.env.PATH ?? '')
    .split(sep)
    .filter(Boolean)
    .map(d => path.resolve(d));
  const targetDir = path.resolve(path.dirname(executablePath));
  return pathDirs.includes(targetDir);
}

function runQuickCommand(
  executable: string,
  args: string[],
  timeoutMs = 12_000,
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(
      executable,
      args,
      { env: buildSanitizedClaudeEnv(), timeout: timeoutMs, maxBuffer: 256 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const code = typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : null;
        resolve({
          ok: false,
          code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? err.message ?? ''),
        });
      },
    );
  });
}

function parseClaudeAuthJson(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Probes whether Claude Code CLI (`claude`) is installed and signed into a Claude account.
 */
export async function probeClaudeCodeStatus(executableOverride?: string): Promise<ClaudeCodeStatus> {
  const resolved = resolveClaudeExecutable(executableOverride);
  if (!resolved) {
    return {
      installed: false,
      executablePath: null,
      onPath: false,
      version: null,
      authenticated: false,
      authMethod: null,
      authDetail: 'Claude Code CLI (claude) was not found on PATH or in ~/.local/bin.',
    };
  }

  const versionRes = await runQuickCommand(resolved, ['--version'], 6000);
  if (!versionRes.ok && versionRes.stderr.includes('ENOENT')) {
    return {
      installed: false,
      executablePath: null,
      onPath: false,
      version: null,
      authenticated: false,
      authMethod: null,
      authDetail: `Executable "${resolved}" could not be launched.`,
    };
  }

  const versionText = (versionRes.stdout || versionRes.stderr).trim().split(/\r?\n/)[0] || null;
  const authRes = await runQuickCommand(resolved, ['auth', 'status', '--json'], 12_000);
  const parsed = parseClaudeAuthJson(authRes.stdout);

  const loggedIn = parsed ? parsed.loggedIn === true : authRes.ok;
  const authMethod = parsed && typeof parsed.authMethod === 'string' && parsed.authMethod !== 'none'
    ? parsed.authMethod
    : null;

  let authDetail: string;
  if (loggedIn) {
    const email = parsed && typeof parsed.email === 'string' && parsed.email.trim() ? parsed.email.trim() : null;
    const plan = parsed && typeof parsed.subscriptionType === 'string' && parsed.subscriptionType.trim()
      ? parsed.subscriptionType.trim()
      : null;
    const parts = [
      authMethod ? `Signed in via ${authMethod}` : 'Signed in to Claude Code',
      email ? `(${email}${plan ? `, ${plan}` : ''})` : plan ? `(${plan})` : null,
    ].filter(Boolean);
    authDetail = parts.join(' ');
  } else {
    const rawDetail = `${authRes.stderr}`.trim();
    authDetail = rawDetail || 'Not signed in. Run `claude auth login` to sign in with your Claude account.';
  }

  return {
    installed: true,
    executablePath: resolved,
    onPath: isClaudeExecutableOnPath(resolved),
    version: versionText,
    authenticated: loggedIn,
    authMethod,
    authDetail,
  };
}

