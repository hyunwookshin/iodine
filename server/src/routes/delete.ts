import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { rootPath } from '../state';

const router = Router();

router.delete('/files', async (req, res) => {
  if (!rootPath) return res.status(400).json({ error: 'No workspace open' });

  const filePath = req.query.path as string;
  if (!filePath) return res.status(400).json({ error: 'path query param is required' });

  try {
    // Relative paths are workspace-relative, never relative to the server's cwd.
    const resolved = path.resolve(rootPath, filePath);
    // Resolve symlinks so a symlink inside workspace pointing outside is caught
    const realResolved = fs.realpathSync(resolved);
    const realRoot = fs.realpathSync(rootPath);
    if (realResolved === realRoot) {
      return res.status(400).json({ error: 'Cannot delete the workspace root' });
    }
    if (!realResolved.startsWith(realRoot + path.sep)) {
      return res.status(400).json({ error: 'Path outside workspace' });
    }

    const stat = await fs.promises.stat(resolved);
    if (stat.isDirectory()) {
      await fs.promises.rm(resolved, { recursive: true });
    } else {
      await fs.promises.unlink(resolved);
    }
    return res.json({ ok: true });
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return res.status(404).json({ error: 'File not found' });
    return res.status(500).json({ error: (e as Error).message });
  }
});

export default router;
