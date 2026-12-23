import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface AgyStatus {
  installed: boolean;
  executablePath: string | null;
  onPath: boolean;
  version: string | null;
  authenticated: boolean;
  authDetail: string;
}

const COMMON_BIN_DIRS = [
  // Antigravity's own installer places `agy` in ~/.gemini/bin/agy.
  () => path.join(os.homedir(), '.gemini', 'bin'),
  () => path.join(os.homedir(), '.local', 'bin'),
  () => '/opt/homebrew/bin',
  () => '/usr/local/bin',
  () => path.join(os.homedir(), 'bin'),
];

/**
 * Strips Gemini / Google API key env vars so `agy` authenticates using the
 * user's signed-in Antigravity Google/Workspace account quota rather than BYOK API billing.
 */
export function buildSanitizedAgyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  delete env.GOOGLE_GENAI_API_KEY;

  // Ensure common user install locations (like ~/.local/bin) are reachable in PATH.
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
 * Finds the `agy` executable on PATH or common macOS/Linux install paths
 * (such as `~/.local/bin/agy` and `/opt/homebrew/bin/agy`).
 */
export function resolveAgyExecutable(override?: string): string | null {
  const candidateOverride = override?.trim() || process.env.IODINE_AGY_BIN?.trim();
  if (candidateOverride) {
    if (path.isAbsolute(candidateOverride) || candidateOverride.includes(path.sep)) {
      return isExecutableFile(candidateOverride) ? candidateOverride : null;
    }
    return candidateOverride;
  }

  const binName = process.platform === 'win32' ? 'agy.exe' : 'agy';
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

function runQuickCommand(
  executable: string,
  args: string[],
  timeoutMs = 5000,
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(
      executable,
      args,
      { env: buildSanitizedAgyEnv(), timeout: timeoutMs, maxBuffer: 256 * 1024 },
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

export function isExecutableOnPath(executablePath: string): boolean {
  if (!path.isAbsolute(executablePath)) return true;
  const sep = process.platform === 'win32' ? ';' : ':';
  const pathDirs = (process.env.PATH ?? '')
    .split(sep)
    .filter(Boolean)
    .map(d => path.resolve(d));
  const targetDir = path.resolve(path.dirname(executablePath));
  return pathDirs.includes(targetDir);
}

/**
 * Probes whether `agy` CLI is installed and signed into a Google/Workspace account.
 */
export async function probeAgyStatus(executableOverride?: string): Promise<AgyStatus> {
  const resolved = resolveAgyExecutable(executableOverride);
  if (!resolved) {
    return {
      installed: false,
      executablePath: null,
      onPath: false,
      version: null,
      authenticated: false,
      authDetail: 'Antigravity CLI (agy) was not found on PATH or in ~/.gemini/bin.',
    };
  }

  const versionRes = await runQuickCommand(resolved, ['--version'], 5000);
  if (!versionRes.ok && versionRes.stderr.includes('ENOENT')) {
    return {
      installed: false,
      executablePath: null,
      onPath: false,
      version: null,
      authenticated: false,
      authDetail: `Executable "${resolved}" could not be launched.`,
    };
  }

  const versionText = (versionRes.stdout || versionRes.stderr).trim().split(/\r?\n/)[0] || null;
  const authRes = await runQuickCommand(resolved, ['login', '--status'], 6000);
  const combinedAuth = `${authRes.stdout}\n${authRes.stderr}`.trim();

  return {
    installed: true,
    executablePath: resolved,
    onPath: isExecutableOnPath(resolved),
    version: versionText,
    authenticated: authRes.ok,
    authDetail: authRes.ok
      ? (combinedAuth || 'Signed in to Antigravity.')
      : (combinedAuth || 'Not signed in. Run `agy login` to authenticate with your Google account.'),
  };
}

