import crypto, { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Saved iograms (architecture graphs) for a workspace, one JSON file each under
 * `~/.iodine/<workspace-md5>/iograms/`. The single `system-graph.json` used before multiple
 * iograms is migrated as the first one.
 */

interface GraphFileRef { path?: unknown }
interface GraphItem { files?: GraphFileRef[] }
export interface StoredGraph {
  nodes: GraphItem[];
  edges: GraphItem[];
  [key: string]: unknown;
}

export interface IogramRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  graph: StoredGraph;
}

export interface IogramSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  nodeCount: number;
  /** Workspace-relative paths the graph's nodes and edges reference. */
  files: string[];
}

const ID_PATTERN = /^[a-z0-9-]{1,64}$/;

export function isIogramId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function workspaceCacheDir(root: string, cacheRoot: string): string {
  return path.join(cacheRoot, crypto.createHash('md5').update(root).digest('hex'));
}

export function iogramsDir(root: string, cacheRoot = path.join(os.homedir(), '.iodine')): string {
  return path.join(workspaceCacheDir(root, cacheRoot), 'iograms');
}

export function isStoredGraph(value: unknown): value is StoredGraph {
  if (!value || typeof value !== 'object') return false;
  const g = value as Record<string, unknown>;
  return Array.isArray(g.nodes) && Array.isArray(g.edges);
}

/** Normalized workspace-relative file refs of a graph. Absolute refs inside the workspace are made relative. */
export function graphFiles(root: string, graph: StoredGraph): string[] {
  const files = new Set<string>();
  for (const item of [...graph.nodes, ...graph.edges]) {
    for (const ref of item?.files ?? []) {
      if (typeof ref?.path !== 'string' || !ref.path.trim()) continue;
      const rel = toWorkspaceRelative(root, ref.path.trim());
      if (rel) files.add(rel);
    }
  }
  return [...files];
}

/** `src/a.ts`, `./src/a.ts` and `<root>/src/a.ts` all become `src/a.ts`; paths outside the workspace give null. */
export function toWorkspaceRelative(root: string, file: string): string | null {
  const rel = path.relative(root, path.resolve(root, file));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function titleFor(graph: StoredGraph): string {
  const focus = graph.focus as { anchor?: unknown } | undefined;
  return typeof focus?.anchor === 'string' ? `Around ${focus.anchor}` : 'Whole workspace';
}

function migrateLegacyGraph(root: string, cacheRoot: string) {
  const dir = iogramsDir(root, cacheRoot);
  const legacy = path.join(workspaceCacheDir(root, cacheRoot), 'system-graph.json');
  if (fs.existsSync(dir) || !fs.existsSync(legacy)) return;
  try {
    const graph: unknown = JSON.parse(fs.readFileSync(legacy, 'utf-8'));
    if (isStoredGraph(graph) && graph.nodes.length > 0) {
      const at = fs.statSync(legacy).mtimeMs;
      writeRecord(root, cacheRoot, { id: randomUUID(), title: titleFor(graph), createdAt: at, updatedAt: at, graph });
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.renameSync(legacy, `${legacy}.migrated`);
  } catch {
    // Leave the legacy file for the next attempt.
  }
}

function writeRecord(root: string, cacheRoot: string, record: IogramRecord) {
  const dir = iogramsDir(root, cacheRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${record.id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
}

function parseRecord(value: unknown): IogramRecord | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (!isIogramId(r.id) || !isStoredGraph(r.graph)) return null;
  if (typeof r.createdAt !== 'number' || typeof r.updatedAt !== 'number') return null;
  return { id: r.id, title: typeof r.title === 'string' ? r.title : titleFor(r.graph), createdAt: r.createdAt, updatedAt: r.updatedAt, graph: r.graph };
}

export function readIogram(root: string, id: string, cacheRoot = path.join(os.homedir(), '.iodine')): IogramRecord | null {
  if (!isIogramId(id)) return null;
  migrateLegacyGraph(root, cacheRoot);
  try {
    return parseRecord(JSON.parse(fs.readFileSync(path.join(iogramsDir(root, cacheRoot), `${id}.json`), 'utf-8')));
  } catch {
    return null;
  }
}

/** All iograms, most recently updated first. */
export function listIograms(root: string, cacheRoot = path.join(os.homedir(), '.iodine')): IogramSummary[] {
  migrateLegacyGraph(root, cacheRoot);
  let names: string[];
  try { names = fs.readdirSync(iogramsDir(root, cacheRoot)); } catch { return []; }
  const summaries: IogramSummary[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const record = readIogram(root, name.slice(0, -5), cacheRoot);
    if (!record) continue;
    summaries.push({
      id: record.id,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      nodeCount: record.graph.nodes.length,
      files: graphFiles(root, record.graph),
    });
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Creates an iogram, or replaces the graph (and optionally title) of an existing one. */
export function saveIogram(
  root: string,
  input: { id?: string; title?: string; graph: StoredGraph },
  cacheRoot = path.join(os.homedir(), '.iodine'),
): IogramRecord {
  const existing = input.id ? readIogram(root, input.id, cacheRoot) : null;
  const now = Date.now();
  const title = input.title?.trim().slice(0, 120) || existing?.title || titleFor(input.graph);
  const record: IogramRecord = {
    id: existing?.id ?? (isIogramId(input.id) ? input.id : randomUUID()),
    title,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    graph: input.graph,
  };
  writeRecord(root, cacheRoot, record);
  return record;
}

export function deleteIogram(root: string, id: string, cacheRoot = path.join(os.homedir(), '.iodine')): boolean {
  if (!isIogramId(id)) return false;
  try {
    fs.unlinkSync(path.join(iogramsDir(root, cacheRoot), `${id}.json`));
    return true;
  } catch {
    return false;
  }
}
