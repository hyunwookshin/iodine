import { execFile } from 'child_process';
import { readdirSync, realpathSync, statSync, type Dirent } from 'fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { executeTool, type ToolResult } from './fileTools';

export const GRAPH_FILE_LIMIT = 160;
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', '.venv', 'venv']);
/** OS clutter and generated lockfiles: they say nothing about architecture. */
const SKIPPED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']);
/** Files `read_file` can't usefully show the model. */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp', '.tif', '.tiff', '.avif', '.heic', '.psd',
  '.pdf', '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.webm', '.wav', '.ogg', '.flac', '.m4a',
  '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.class', '.pyc', '.wasm', '.node', '.bin',
  '.sqlite', '.db',
]);

type FocusedScope = { root: string; realRoot: string; anchor: string; seeds: readonly string[]; files: readonly string[] };
type GraphScope = { kind: 'full' } | { kind: 'needs-file' } | ({ kind: 'focused' } & FocusedScope);

/** Which workspace files count toward the limit and can appear in a focused graph. */
interface FileFilter {
  dir(rel: string, name: string): boolean;
  file(rel: string, name: string): boolean;
}

function entries(dir: string): Dirent[] {
  try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

/** Files git shows (tracked plus untracked, minus ignored), relative to `root`, or null outside a repo. */
function gitVisibleFiles(root: string): Promise<string[] | null> {
  return new Promise(done => {
    execFile('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 10_000 },
      (err, stdout) => done(err ? null : stdout.split('\0').filter(Boolean).map(p => p.split('/').join(sep))));
  });
}

async function buildFilter(root: string): Promise<FileFilter> {
  const gitFiles = await gitVisibleFiles(root);
  const visibleFiles = gitFiles && new Set(gitFiles);
  const visibleDirs = gitFiles && new Set(gitFiles.flatMap(file => {
    const dirs: string[] = [];
    for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) dirs.push(dir);
    return dirs;
  }));
  return {
    dir: (rel, name) => !IGNORED_DIRS.has(name) && (!visibleDirs || visibleDirs.has(rel)),
    file: (rel, name) => !SKIPPED_FILES.has(name)
      && !BINARY_EXTENSIONS.has(extname(name).toLowerCase())
      && (!visibleFiles || visibleFiles.has(rel)),
  };
}

function exceedsLimit(root: string, filter: FileFilter): boolean {
  let count = 0;
  const dirs = [root];
  for (let i = 0; i < dirs.length; i++) {
    for (const entry of entries(dirs[i])) {
      const path = join(dirs[i], entry.name);
      if (entry.isDirectory()) {
        if (filter.dir(relative(root, path), entry.name)) dirs.push(path);
      } else if (entry.isFile() && filter.file(relative(root, path), entry.name) && ++count > GRAPH_FILE_LIMIT) {
        return true;
      }
    }
  }
  return false;
}

function workspaceFilePath(root: string, input: unknown): string | null {
  if (typeof input !== 'string' || !input.trim()) return null;
  const rel = relative(root, resolve(root, input));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  if (rel.split(sep).slice(0, -1).some(part => IGNORED_DIRS.has(part))) return null;
  return rel;
}

function isRegularWorkspaceFile(root: string, realRoot: string, rel: string): boolean {
  const target = join(root, rel);
  try {
    return realpathSync(target) === join(realRoot, rel) && statSync(target).isFile();
  } catch { return false; }
}

/**
 * Small workspaces get a full graph. Larger ones get a graph of up to GRAPH_FILE_LIMIT files
 * found breadth-first from the seed files (what the user is looking at, most important first),
 * or are refused when there is no valid seed. Gitignored, binary and clutter files neither count
 * toward the limit nor appear in the list.
 */
export async function selectGraphScope(workspace: string, seedFiles: readonly unknown[], forceFocus = false): Promise<GraphScope> {
  const root = resolve(workspace);
  const filter = await buildFilter(root);
  if (!forceFocus && !exceedsLimit(root, filter)) return { kind: 'full' };

  let realRoot: string;
  try { realRoot = realpathSync(root); } catch { return { kind: 'needs-file' }; }
  // Seeds are always included, even if the filter would skip them: the user chose them.
  const seeds: string[] = [];
  for (const seed of seedFiles) {
    const rel = workspaceFilePath(root, seed);
    if (rel && !seeds.includes(rel) && isRegularWorkspaceFile(root, realRoot, rel)) seeds.push(rel);
    if (seeds.length >= GRAPH_FILE_LIMIT) break;
  }
  if (!seeds.length) return { kind: 'needs-file' };
  const anchor = seeds[0];

  // All files are leaves. Visiting directories by distance from the seeds (including parent
  // links) and emitting their immediate files gives BFS order without queuing leaves.
  const files = [...seeds];
  const dirs: string[] = [];
  const visited = new Set<string>();
  for (const seed of seeds) {
    const dir = dirname(join(root, seed));
    if (!visited.has(dir)) { visited.add(dir); dirs.push(dir); }
  }
  const enqueue = (dir: string) => {
    if (visited.has(dir)) return;
    visited.add(dir);
    dirs.push(dir);
  };
  for (let i = 0; i < dirs.length && files.length < GRAPH_FILE_LIMIT; i++) {
    const dir = dirs[i];
    const sorted = entries(dir).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of sorted) {
      const path = join(dir, entry.name);
      const rel = relative(root, path);
      if (entry.isDirectory() && filter.dir(rel, entry.name)) enqueue(path);
      if (!entry.isFile() || seeds.includes(rel) || !filter.file(rel, entry.name)) continue;
      files.push(rel);
      if (files.length === GRAPH_FILE_LIMIT) break;
    }
    if (dir !== root) enqueue(dirname(dir));
  }
  return { kind: 'focused', root, realRoot, anchor, seeds, files };
}

export function focusedGraphTools(scope: FocusedScope) {
  const allowed = new Set(scope.files);
  return {
    allowedTools: new Set(['read_file']),
    async onToolIntercept(name: string, input: Record<string, unknown>): Promise<ToolResult> {
      const rel = workspaceFilePath(scope.root, input.path);
      if (name !== 'read_file' || !rel || !allowed.has(rel) || !isRegularWorkspaceFile(scope.root, scope.realRoot, rel)) {
        return { content: 'Read only files in the focused graph file list.', preview: 'Outside graph scope', error: true };
      }
      return executeTool(name, { ...input, path: join(scope.root, rel) }, undefined, scope.root);
    },
  };
}
