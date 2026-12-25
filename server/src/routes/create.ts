import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { rootPath } from '../state';
import { validatePath } from '../services/fileSystem';

const router = Router();

function isInsideWorkspace(target: string, root: string): boolean {
  try {
    validatePath(target, root);
    return true;
  } catch {
    return false;
  }
}

router.post('/files/create', async (req, res) => {
  const { path: filePath, type } = req.body as { path?: string; type?: 'file' | 'directory' };

  if (!filePath || (type !== 'file' && type !== 'directory')) {
    return res.status(400).json({ error: 'path and type ("file" | "directory") are required' });
  }

  const currentRoot = rootPath;
  if (!currentRoot) return res.status(400).json({ error: 'No workspace open' });

  // Resolve against the workspace root so relative paths work correctly.
  const resolved = path.resolve(currentRoot, filePath);
  // validatePath follows symlinks in the existing ancestors, so `link/x` with `link` pointing
  // outside the workspace is refused even though the new file itself does not exist yet.
  if (!isInsideWorkspace(resolved, currentRoot) || resolved === path.resolve(currentRoot)) {
    return res.status(400).json({ error: 'Path outside workspace' });
  }

  // Check for existence first — never overwrite
  try {
    await fs.promises.access(resolved);
    return res.status(409).json({ error: `"${path.basename(resolved)}" already exists` });
  } catch {
    // doesn't exist — proceed
  }

  try {
    if (type === 'directory') {
      await fs.promises.mkdir(resolved);
    } else {
      await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
      await fs.promises.writeFile(resolved, '', 'utf-8');
    }
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

router.post('/files/rename', async (req, res) => {
  const { oldPath, newName } = req.body as { oldPath?: string; newName?: string };

  if (!oldPath || !newName) {
    return res.status(400).json({ error: 'oldPath and newName are required' });
  }

  const currentRoot = rootPath;
  if (!currentRoot) return res.status(400).json({ error: 'No workspace open' });

  // A new name is a single path segment; anything else would move the entry elsewhere.
  if (newName === '.' || newName === '..' || /[\\/]/.test(newName)) {
    return res.status(400).json({ error: 'newName must be a plain file or folder name' });
  }

  const resolvedOld = path.resolve(currentRoot, oldPath);
  // Symlinks are followed, so a link pointing outside the workspace is refused like before.
  // Renaming the workspace root is never allowed.
  if (resolvedOld === path.resolve(currentRoot) || !isInsideWorkspace(resolvedOld, currentRoot)) {
    return res.status(400).json({ error: 'Path outside workspace' });
  }

  const newPath = path.join(path.dirname(resolvedOld), newName);
  if (!isInsideWorkspace(newPath, currentRoot)) {
    return res.status(400).json({ error: 'New path outside workspace' });
  }

  // Check source exists
  try {
    await fs.promises.access(resolvedOld);
  } catch {
    return res.status(404).json({ error: `"${path.basename(resolvedOld)}" does not exist` });
  }

  // Same collision check as create — 409 if target already exists
  try {
    await fs.promises.access(newPath);
    return res.status(409).json({ error: `"${newName}" already exists` });
  } catch {
    // doesn't exist — proceed
  }

  try {
    await fs.promises.rename(resolvedOld, newPath);
    return res.json({ ok: true, newPath });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

export default router;
