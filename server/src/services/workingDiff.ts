import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * The workspace's uncommitted changes against git HEAD, for the editor's Diff Mode: every
 * modified, staged, deleted or renamed tracked file (`git diff HEAD`), plus new files git doesn't
 * ignore, parsed into hunks. Paths are workspace-relative.
 */

export interface DiffLine {
  type: 'context' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export type DiffFileStatus = 'modified' | 'added' | 'deleted' | 'renamed';

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  binary?: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface WorkingDiff {
  repo: boolean;
  files: DiffFile[];
  /** Set when the diff was cut short to keep the response small. */
  truncated?: boolean;
}

/** Keeps one response reasonable for a big uncommitted change. */
const MAX_DIFF_LINES = 20_000;
const MAX_UNTRACKED_FILES = 100;
const MAX_UNTRACKED_BYTES = 256 * 1024;

const unquote = (p: string) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1).replace(/\\(.)/g, '$1') : p);

/** Parses `git diff` output (no color, prefixes a/ and b/) into files and hunks. */
export function parseUnifiedDiff(output: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of output.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const m = raw.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/);
      file = { path: unquote(m?.[2] ?? m?.[1] ?? ''), status: 'modified', additions: 0, deletions: 0, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (raw.startsWith('new file mode')) file.status = 'added';
      else if (raw.startsWith('deleted file mode')) file.status = 'deleted';
      else if (raw.startsWith('rename from ')) { file.status = 'renamed'; file.oldPath = unquote(raw.slice('rename from '.length)); }
      else if (raw.startsWith('rename to ')) file.path = unquote(raw.slice('rename to '.length));
      else if (raw.startsWith('Binary files ')) file.binary = true;
    }
    const header = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      hunk = { header: raw, oldStart: oldLine, newStart: newLine, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk || raw.startsWith('\\')) continue; // "\ No newline at end of file"
    if (raw.startsWith('+')) {
      hunk.lines.push({ type: 'add', text: raw.slice(1), newLine: newLine++ });
      file.additions++;
    } else if (raw.startsWith('-')) {
      hunk.lines.push({ type: 'del', text: raw.slice(1), oldLine: oldLine++ });
      file.deletions++;
    } else if (raw.startsWith(' ')) {
      hunk.lines.push({ type: 'context', text: raw.slice(1), oldLine: oldLine++, newLine: newLine++ });
    }
  }
  return files;
}

/** A new file as one all-added hunk, or a binary marker. */
function untrackedFile(root: string, rel: string): DiffFile | null {
  const abs = path.join(root, rel);
  let stat: fs.Stats;
  try { stat = fs.statSync(abs); } catch { return null; }
  if (!stat.isFile()) return null;
  if (stat.size > MAX_UNTRACKED_BYTES) {
    return { path: rel, status: 'added', binary: true, additions: 0, deletions: 0, hunks: [] };
  }
  const buffer = fs.readFileSync(abs);
  if (buffer.includes(0)) return { path: rel, status: 'added', binary: true, additions: 0, deletions: 0, hunks: [] };
  const text = buffer.toString('utf-8');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return {
    path: rel,
    status: 'added',
    additions: lines.length,
    deletions: 0,
    hunks: lines.length ? [{
      header: `@@ -0,0 +1,${lines.length} @@`,
      oldStart: 0,
      newStart: 1,
      lines: lines.map((line, i) => ({ type: 'add' as const, text: line, newLine: i + 1 })),
    }] : [],
  };
}

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 20_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Caps the total number of diff lines; files past the cap keep their header and counts only. */
function capLines(files: DiffFile[]): { files: DiffFile[]; truncated: boolean } {
  let budget = MAX_DIFF_LINES;
  let truncated = false;
  for (const file of files) {
    const lines = file.hunks.reduce((sum, h) => sum + h.lines.length, 0);
    if (lines <= budget) { budget -= lines; continue; }
    file.hunks = [];
    truncated = true;
  }
  return { files, truncated };
}

export async function workingDiff(root: string): Promise<WorkingDiff> {
  try {
    await git(root, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { repo: false, files: [] };
  }
  let hasHead = true;
  try { await git(root, ['rev-parse', '--verify', 'HEAD']); } catch { hasHead = false; }

  const tracked = hasHead
    ? parseUnifiedDiff(await git(root, ['diff', 'HEAD', '--relative', '--no-color', '--no-ext-diff', '-M', '-U3', '--', '.']))
    : [];
  // Before the first commit everything is new, so staged files are listed with the untracked ones.
  const newFiles = (await git(root, ['ls-files', '--others', '--exclude-standard', ...(hasHead ? [] : ['--cached']), '-z', '--', '.']))
    .split('\0').filter(Boolean);
  const untracked = newFiles.slice(0, MAX_UNTRACKED_FILES)
    .map(rel => untrackedFile(root, rel))
    .filter((f): f is DiffFile => f !== null);

  const all = [...tracked, ...untracked].sort((a, b) => a.path.localeCompare(b.path));
  const { files, truncated } = capLines(all);
  return { repo: true, files, ...(truncated || newFiles.length > MAX_UNTRACKED_FILES ? { truncated: true } : {}) };
}
