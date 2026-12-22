import { Router } from 'express';
import { resolveTerminalApproval } from '../services/terminalCommands';

const router = Router();

router.post('/agent/terminal/approval', async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
    id?: unknown;
    approved?: unknown;
    remember?: unknown;
    scope?: unknown;
  };
  const { id, approved, remember, scope } = body;
  if (typeof id !== 'string' || !id.trim() || typeof approved !== 'boolean') {
    return res.status(400).json({ error: 'id and approved are required' });
  }
  if (scope !== undefined && scope !== 'exact' && scope !== 'directory' && scope !== 'similar') {
    return res.status(400).json({ error: 'scope must be exact, directory, or similar' });
  }

  if (!await resolveTerminalApproval(id, approved, remember === true, scope)) {
    return res.status(404).json({ error: 'Command approval request was not found or has expired' });
  }

  return res.json({ ok: true });
});

export default router;
