import { Router } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { rootPath } from '../state';
import { validatePath } from '../services/fileSystem';
import { listIograms, readIogram, toWorkspaceRelative } from '../services/iogramStore';
import { rankIograms } from '../services/iogramMatch';
import { SUMMARY_SYSTEM_PROMPT } from '../prompts/summarySystem';
import { DIRECTORY_SUMMARY_SYSTEM_PROMPT } from '../prompts/directorySummarySystem';
import { lowestRankedModel } from '../services/subagents/types';
import { runSseTextGeneration } from './llmStream';

const router = Router();

type SummaryCache = {
  dir: string;
  contentHash: string;
  suffix: string;
  latestName: string;
};

function summaryCache(workspaceRoot: string, relPath: string, contentHash: string, directory: boolean): SummaryCache {
  const wh = crypto.createHash('md5').update(workspaceRoot).digest('hex');
  const ph = crypto.createHash('md5').update(relPath).digest('hex');
  return {
    dir: path.join(os.homedir(), '.iodine', wh, ph),
    contentHash,
    suffix: directory ? '_ai_dir_summary.md' : '_ai_summary.md',
    latestName: directory ? 'latest_ai_dir_summary.md' : 'latest_ai_summary.md',
  };
}

async function readSummaryCache(cache: SummaryCache): Promise<{ content: string; obsolete?: boolean } | null> {
  try {
    return { content: await fs.promises.readFile(path.join(cache.dir, `${cache.contentHash}${cache.suffix}`), 'utf-8') };
  } catch { /* exact hash miss — check latest */ }

  try {
    return { content: await fs.promises.readFile(path.join(cache.dir, cache.latestName), 'utf-8'), obsolete: true };
  } catch {
    return null;
  }
}

async function writeSummaryCache(cache: SummaryCache, content: string): Promise<void> {
  await fs.promises.mkdir(cache.dir, { recursive: true });
  const filename = `${cache.contentHash}${cache.suffix}`;
  try {
    const existing = await fs.promises.readdir(cache.dir);
    await Promise.all(
      existing
        .filter((file) => file.endsWith(cache.suffix) && file !== filename)
        .map((file) => fs.promises.unlink(path.join(cache.dir, file)).catch(() => {})),
    );
  } catch { /* directory may be empty or unreadable */ }

  await fs.promises.writeFile(path.join(cache.dir, filename), content, 'utf-8');
  // Windows may disallow symlinks; the hash-named cache remains usable either way.
  const latestPath = path.join(cache.dir, cache.latestName);
  try {
    try { await fs.promises.unlink(latestPath); } catch { /* didn't exist */ }
    await fs.promises.symlink(filename, latestPath);
  } catch {
    try { await fs.promises.writeFile(latestPath, content, 'utf-8'); } catch { /* non-fatal */ }
  }
}

// ── GET /api/ai-summary — check cache ─────────────────────────────────────────

router.get('/ai-summary', async (req, res) => {
  const relPath = req.query.path as string;
  const overrideWs = req.query.workspacePath as string | undefined;
  const effectiveRoot = overrideWs || rootPath;
  if (!relPath || !effectiveRoot) return res.json({ content: null });

  const absPath = path.join(effectiveRoot, relPath);
  let fileContent: string;
  try {
    validatePath(absPath, effectiveRoot);
    fileContent = await fs.promises.readFile(absPath, 'utf-8');
  } catch {
    return res.json({ content: null });
  }

  const contentHash = crypto.createHash('md5').update(fileContent).digest('hex');
  const cached = await readSummaryCache(summaryCache(effectiveRoot, relPath, contentHash, false));
  return res.json(cached ?? { content: null });
});

// ── POST /api/ai-summary/generate — generate, stream, cache ───────────────────

router.post('/ai-summary/generate', async (req, res) => {
  const { filePath, provider: providerId, model, workspacePath: overrideWs } = req.body as {
    filePath?: string;
    provider?: string;
    model?: string;
    workspacePath?: string;
  };

  const effectiveRoot = overrideWs || rootPath;
  if (!effectiveRoot || !filePath) {
    return res.status(400).json({ error: 'Missing workspace or filePath' });
  }

  const absPath = path.join(effectiveRoot, filePath);
  let fileContent: string;
  try {
    validatePath(absPath, effectiveRoot);
    fileContent = await fs.promises.readFile(absPath, 'utf-8');
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'OUTSIDE_ROOT') return res.status(403).json({ error: 'Path outside workspace' });
    return res.status(404).json({ error: 'File not found' });
  }

  const maxChars = 80_000;
  const fileExcerpt = fileContent.length > maxChars
    ? fileContent.slice(0, maxChars) + '\n\n[... content truncated at 80 000 characters ...]'
    : fileContent;
  const relPath = toWorkspaceRelative(effectiveRoot, filePath);
  const [best] = relPath ? rankIograms(listIograms(effectiveRoot), [{ path: relPath, weight: 1 }]) : [];
  const iogram = best?.covers ? readIogram(effectiveRoot, best.id) : null;
  const graphText = iogram ? JSON.stringify(iogram.graph, null, 2) : '';
  const userMessage = [
    `File: ${filePath}`,
    '---',
    fileExcerpt,
    '---',
    graphText ? `System Architecture (JSON):\n${graphText}` : 'System Architecture: not available',
  ].join('\n');

  const contentHash = crypto.createHash('md5').update(fileContent).digest('hex');
  const cache = summaryCache(effectiveRoot, filePath, contentHash, false);
  const selectedProvider = providerId || 'anthropic';
  const selectedModel = model || lowestRankedModel(selectedProvider);

  await runSseTextGeneration(res, {
    provider: selectedProvider,
    model: selectedModel,
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    userMessage,
    onComplete: async (accumulated, abortSignal) => {
      if (!abortSignal.aborted && accumulated) await writeSummaryCache(cache, accumulated);
    },
  });
});

// ── Directory summary helpers ──────────────────────────────────────────────────

/** Walk a directory recursively and return all relative file paths (sorted). */
function walkDir(root: string, base: string = root): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__pycache__') continue;
    const absPath = path.join(root, entry.name);
    if (entry.isDirectory()) results.push(...walkDir(absPath, base));
    else results.push(path.relative(base, absPath));
  }
  return results.sort();
}

function dirContentsHash(files: string[]): string {
  return crypto.createHash('md5').update(files.join('\n')).digest('hex');
}

// ── GET /api/ai-directory-summary — check cache ────────────────────────────────

router.get('/ai-directory-summary', async (req, res) => {
  const relPath = req.query.path as string;
  if (!relPath || !rootPath) return res.json({ content: null });

  const absPath = path.join(rootPath, relPath);
  try {
    validatePath(absPath, rootPath);
    if (!fs.statSync(absPath).isDirectory()) return res.json({ content: null });
  } catch {
    return res.json({ content: null });
  }

  const files = walkDir(absPath);
  const contentHash = dirContentsHash(files);
  const cached = await readSummaryCache(summaryCache(rootPath, relPath, contentHash, true));
  return res.json(cached ?? { content: null });
});

// ── POST /api/ai-directory-summary/generate — generate, stream, cache ─────────

router.post('/ai-directory-summary/generate', async (req, res) => {
  const { dirPath, provider: providerId, model } = req.body as {
    dirPath?: string;
    provider?: string;
    model?: string;
  };

  if (!rootPath || !dirPath) {
    return res.status(400).json({ error: 'Missing workspace or dirPath' });
  }

  const absPath = path.join(rootPath, dirPath);
  try {
    validatePath(absPath, rootPath);
    if (!fs.statSync(absPath).isDirectory()) {
      return res.status(400).json({ error: 'Path is not a directory' });
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'OUTSIDE_ROOT') return res.status(403).json({ error: 'Path outside workspace' });
    return res.status(404).json({ error: 'Directory not found' });
  }

  const files = walkDir(absPath);
  const contentHash = dirContentsHash(files);
  const cache = summaryCache(rootPath, dirPath, contentHash, true);
  const fileList = files.length > 0 ? files.map((file) => `  ${file}`).join('\n') : '  (empty directory)';
  const userMessage = `Directory: ${dirPath}\n\nFiles (${files.length} total):\n${fileList}`;
  const selectedProvider = providerId || 'anthropic';
  const selectedModel = model || lowestRankedModel(selectedProvider);

  await runSseTextGeneration(res, {
    provider: selectedProvider,
    model: selectedModel,
    systemPrompt: DIRECTORY_SUMMARY_SYSTEM_PROMPT,
    userMessage,
    onComplete: async (accumulated, abortSignal) => {
      if (!abortSignal.aborted && accumulated) await writeSummaryCache(cache, accumulated);
    },
  });
});

export default router;
