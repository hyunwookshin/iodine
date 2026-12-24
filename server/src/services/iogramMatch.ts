import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import { toWorkspaceRelative, type IogramSummary } from './iogramStore';

/**
 * Picks the iogram that best reflects the code the user is looking at. Context comes in tiers:
 * open editor tabs (the active and unsaved ones weigh more), else files agents touched in past
 * conversations, else files changed in the last few commits.
 */

export interface WeightedFile {
  /** Workspace-relative path with forward slashes. */
  path: string;
  weight: number;
}

export type IogramContextTier = 'open' | 'agent' | 'commits';

export interface IogramContext {
  tier: IogramContextTier | null;
  files: WeightedFile[];
}

export interface OpenFileInput {
  path: string;
  active?: boolean;
  dirty?: boolean;
}

const MAX_CONTEXT_FILES = 40;
export const RECENT_COMMIT_COUNT = 5;
/** A file matches an iogram when the iogram references it or another file in its directory. */
const COVERED = 0.5;

const dirOf = (file: string) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');

/** How well one file is represented by an iogram's file refs: 1 exact, 0.5 same folder, less for a shared ancestor. */
export function fileMatch(file: string, refs: ReadonlySet<string>, refDirs: ReadonlySet<string>): number {
  if (refs.has(file)) return 1;
  const dir = dirOf(file);
  if (refDirs.has(dir)) return COVERED;
  const parts = dir ? dir.split('/') : [];
  for (let depth = parts.length - 1; depth > 0; depth--) {
    if (refDirs.has(parts.slice(0, depth).join('/'))) return (COVERED / 2) * (depth / parts.length);
  }
  return 0;
}

export interface RankedIogram {
  id: string;
  score: number;
  /** Share of the iogram's own refs that are context files; prefers focused iograms on ties. */
  coverage: number;
  /** At least one context file is referenced, or shares a folder with a reference. */
  covers: boolean;
}

/** Iograms that relate to the context at all, best first: score, then focus, then most recently updated. */
export function rankIograms(iograms: readonly IogramSummary[], context: readonly WeightedFile[]): RankedIogram[] {
  const contextPaths = new Set(context.map(f => f.path));
  const ranked = iograms.map(iogram => {
    const refs = new Set(iogram.files);
    const refDirs = new Set<string>();
    // The workspace root only counts as a folder when the iogram references a root-level file,
    // so README.md doesn't match every iogram.
    for (const ref of refs) {
      if (!dirOf(ref)) refDirs.add('');
      for (let dir = dirOf(ref); dir; dir = dirOf(dir)) refDirs.add(dir);
    }
    let score = 0;
    let covers = false;
    for (const file of context) {
      const match = fileMatch(file.path, refs, refDirs);
      score += file.weight * match;
      if (match >= COVERED) covers = true;
    }
    const exact = iogram.files.filter(f => contextPaths.has(f)).length;
    return { id: iogram.id, score, coverage: refs.size ? exact / refs.size : 0, covers, updatedAt: iogram.updatedAt };
  });
  return ranked
    .filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score || b.coverage - a.coverage || b.updatedAt - a.updatedAt)
    .map(({ updatedAt: _updatedAt, ...rest }) => rest);
}

function existingFiles(root: string, files: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const file of files) {
    const rel = toWorkspaceRelative(root, file);
    if (!rel || seen.has(rel)) continue;
    try {
      if (fs.statSync(path.join(root, rel)).isFile()) seen.add(rel);
    } catch { /* deleted since */ }
    if (seen.size >= MAX_CONTEXT_FILES) break;
  }
  return [...seen];
}

const runGit = promisify(execFile);

/**
 * Seeds for the menu's Git button, separate from the context tiers: uncommitted changes (staged,
 * unstaged and non-ignored new files, each once), or the last commit's files when the working tree
 * is clean. Deleted files are skipped. Null outside a repository or without history. A tree whose
 * only changes are deletions is still dirty, so it gives null rather than falling back to HEAD.
 */
export async function resolveGitContext(root: string) {
  const git = async (...args: string[]) => (await runGit('git', args, {
    cwd: root, timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
  })).stdout;
  try {
    const status = await git('status', '--porcelain=v1', '-z', '--no-renames', '-uall', '--', '.');
    let paths: string[];
    if (status) {
      // Porcelain paths are repo-relative even when the workspace is a subdirectory.
      const prefix = (await git('rev-parse', '--show-prefix')).replace(/\n$/, '');
      paths = status.split('\0').filter(Boolean).map(entry => entry.slice(3 + prefix.length));
    } else {
      const head = await git('show', '--first-parent', '--relative', '--name-only', '--format=', '-z', 'HEAD', '--', '.');
      paths = head.split('\0').filter(Boolean);
    }
    const files = existingFiles(root, paths);
    return files.length ? { source: status ? 'changes' as const : 'lastCommit' as const, files } : null;
  } catch {
    return null; // Not a repository, no HEAD, or Git unavailable.
  }
}

/** Files changed in the last `count` commits, newest first, that still exist. */
export function recentCommitFiles(root: string, count = RECENT_COMMIT_COUNT): Promise<string[]> {
  return new Promise(resolve => {
    execFile('git', ['log', `-${count}`, '--name-only', '--pretty=format:'], { cwd: root, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(err ? [] : existingFiles(root, stdout.split('\n').map(line => line.trim()).filter(Boolean))));
  });
}

/**
 * The first non-empty tier: open tabs, then agent-touched files, then recent commits. Open tabs
 * are weighted: active 3, unsaved 2, others 1.
 */
export async function resolveIogramContext(
  root: string,
  input: { openFiles?: readonly OpenFileInput[]; agentFiles?: readonly string[] },
): Promise<IogramContext> {
  const open = (input.openFiles ?? []).filter(f => f && typeof f.path === 'string');
  const weights = new Map<string, number>();
  for (const file of open) {
    const rel = toWorkspaceRelative(root, file.path);
    if (!rel) continue;
    const weight = file.active ? 3 : file.dirty ? 2 : 1;
    weights.set(rel, Math.max(weights.get(rel) ?? 0, weight));
  }
  const openFiles = existingFiles(root, weights.keys());
  if (openFiles.length) {
    return { tier: 'open', files: openFiles.map(f => ({ path: f, weight: weights.get(f)! })).sort((a, b) => b.weight - a.weight) };
  }
  const agentFiles = existingFiles(root, (input.agentFiles ?? []).filter((f): f is string => typeof f === 'string'));
  if (agentFiles.length) return { tier: 'agent', files: agentFiles.map(f => ({ path: f, weight: 1 })) };
  const commitFiles = await recentCommitFiles(root);
  if (commitFiles.length) return { tier: 'commits', files: commitFiles.map(f => ({ path: f, weight: 1 })) };
  return { tier: null, files: [] };
}

/** Parses the client's `{ openFiles, agentFiles }` body defensively. */
export function parseContextInput(body: unknown): { openFiles: OpenFileInput[]; agentFiles: string[] } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const openFiles = Array.isArray(b.openFiles)
    ? b.openFiles.filter((f): f is OpenFileInput => !!f && typeof (f as OpenFileInput).path === 'string').slice(0, 100)
    : [];
  const agentFiles = Array.isArray(b.agentFiles) ? b.agentFiles.filter((f): f is string => typeof f === 'string').slice(0, 200) : [];
  return { openFiles, agentFiles };
}
