import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  getAttributionStore,
  MAX_TRACKED_BYTES,
  type Tombstone,
  type WorkingDiffWriter,
  type WriterId,
} from './attribution';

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
  /** add lines: the line's writer; del lines: the tombstone's writer. Absent for context. */
  writer?: WriterId;
  /** Earlier writers overwritten on this line, newest first. */
  over?: WriterId[];
  /** True when overlapping external/command windows made attribution ambiguous. */
  ambiguous?: boolean;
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
  /** Every writer referenced in hunk lines, keyed by WriterId. */
  writers?: Record<string, WorkingDiffWriter>;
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

function readDiskTextForAttribution(root: string, relPath: string, status: DiffFileStatus): string | null {
  if (status === 'deleted') return '';
  const abs = path.join(root, relPath);
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_TRACKED_BYTES) return null;
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return null;
    return buf.toString('utf-8');
  } catch {
    return null;
  }
}

function nextNewLineAnchor(lines: readonly DiffLine[], delIndex: number, fallbackEnd: number, hunkNewStart: number): number {
  for (let j = delIndex + 1; j < lines.length; j++) {
    const nl = lines[j].newLine;
    if (nl !== undefined) return nl - 1;
  }
  // No following new-side line in this hunk: if there was a preceding new-side line, anchor right after it.
  for (let j = delIndex - 1; j >= 0; j--) {
    const nl = lines[j].newLine;
    if (nl !== undefined) return nl;
  }
  return hunkNewStart > 0 ? Math.min(fallbackEnd, hunkNewStart - 1) : 0;
}

function matchTombstoneForDeletion(
  tombstones: readonly Tombstone[],
  consumed: Set<string>,
  anchor: number,
  text: string,
): { writer: WriterId; ambiguous?: boolean } | null {
  // Pass 1: exact anchor + exact text match.
  for (let ti = 0; ti < tombstones.length; ti++) {
    const t = tombstones[ti];
    if (t.before !== anchor) continue;
    for (let li = 0; li < t.text.length; li++) {
      const key = `${ti}:${li}`;
      if (!consumed.has(key) && t.text[li] === text) {
        consumed.add(key);
        return { writer: t.writer, ...(t.ambiguous ? { ambiguous: true } : {}) };
      }
    }
  }
  // Pass 2: nearby anchor (within +/- 2 lines, e.g. replacement block) + exact text match.
  for (let ti = 0; ti < tombstones.length; ti++) {
    const t = tombstones[ti];
    if (Math.abs(t.before - anchor) > 2) continue;
    for (let li = 0; li < t.text.length; li++) {
      const key = `${ti}:${li}`;
      if (!consumed.has(key) && t.text[li] === text) {
        consumed.add(key);
        return { writer: t.writer, ...(t.ambiguous ? { ambiguous: true } : {}) };
      }
    }
  }
  return null;
}

export async function workingDiff(root: string, cacheRoot?: string): Promise<WorkingDiff> {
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

  // Attach line attribution (best-effort per file; store errors never break the diff view).
  const writers: Record<string, WorkingDiffWriter> = {};
  const referencedWriters = new Set<WriterId>();

  try {
    const store = getAttributionStore(root, cacheRoot);
    await store.reconcileHeadMove();

    for (const file of files) {
      if (file.binary || file.hunks.length === 0) continue;
      try {
        if (file.oldPath) {
          await store.handleRename(file.oldPath, file.path);
        }
        const diskContent = readDiskTextForAttribution(root, file.path, file.status);
        if (diskContent === null) continue;
        const record = await store.attributionFor(file.path, diskContent);
        if (!record) continue;

        const consumedTombstones = new Set<string>();
        for (const hunk of file.hunks) {
          for (let i = 0; i < hunk.lines.length; i++) {
            const line = hunk.lines[i];
            if (line.type === 'add' && line.newLine !== undefined) {
              const entry = record.lines[line.newLine - 1];
              const writerId: WriterId = entry && entry.writer !== 'base' ? entry.writer : 'external';
              line.writer = writerId;
              referencedWriters.add(writerId);
              if (entry?.over?.length) {
                line.over = entry.over;
                for (const prev of entry.over) referencedWriters.add(prev);
              }
              if (entry?.ambiguous) line.ambiguous = true;
            } else if (line.type === 'del') {
              const anchor = nextNewLineAnchor(hunk.lines, i, record.lines.length, hunk.newStart);
              const matched = matchTombstoneForDeletion(record.tombstones, consumedTombstones, anchor, line.text);
              if (matched) {
                line.writer = matched.writer;
                referencedWriters.add(matched.writer);
                if (matched.ambiguous) line.ambiguous = true;
              } else {
                // Pair each deleted line positionally with the corresponding added line in the
                // immediately following replacement block (clamping to the last added line when
                // deletions outnumber additions), so multi-writer adjacent replacements don't
                // credit every deleted line to the first added line's writer.
                let delStart = i;
                while (delStart > 0 && hunk.lines[delStart - 1].type === 'del') delStart--;
                let delEnd = i + 1;
                while (delEnd < hunk.lines.length && hunk.lines[delEnd].type === 'del') delEnd++;
                let addEnd = delEnd;
                while (addEnd < hunk.lines.length && hunk.lines[addEnd].type === 'add') addEnd++;

                const addCount = addEnd - delEnd;
                if (addCount > 0) {
                  const delOffset = i - delStart;
                  const pairedAdd = hunk.lines[delEnd + Math.min(delOffset, addCount - 1)];
                  if (pairedAdd?.newLine !== undefined) {
                    const addEntry = record.lines[pairedAdd.newLine - 1];
                    const writerId: WriterId = addEntry && addEntry.writer !== 'base' ? addEntry.writer : 'external';
                    line.writer = writerId;
                    referencedWriters.add(writerId);
                    if (addEntry?.ambiguous) line.ambiguous = true;
                  } else {
                    line.writer = 'external';
                    referencedWriters.add('external');
                  }
                } else {
                  line.writer = 'external';
                  referencedWriters.add('external');
                }
              }
            }
          }
        }
      } catch {
        // Degrade gracefully for this file: hunks render without chips.
      }
    }

    for (const id of referencedWriters) {
      writers[id] = store.resolveWriter(id);
    }
  } catch {
    // Store-level failure degrades gracefully: return diff without attribution.
  }

  return {
    repo: true,
    files,
    ...(truncated || newFiles.length > MAX_UNTRACKED_FILES ? { truncated: true } : {}),
    ...(Object.keys(writers).length > 0 ? { writers } : {}),
  };
}
