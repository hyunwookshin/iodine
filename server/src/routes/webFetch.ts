import { Router } from 'express';
import { resolveWebFetchApproval } from '../services/webFetch';

const router = Router();

router.post('/agent/web-fetch/approval', (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
    id?: unknown;
    approved?: unknown;
  };
  const { id, approved } = body;
  if (typeof id !== 'string' || !id.trim() || typeof approved !== 'boolean') {
    return res.status(400).json({ error: 'id and approved are required' });
  }

  if (!resolveWebFetchApproval(id, approved)) {
    return res.status(404).json({ error: 'Web fetch approval request was not found or has expired' });
  }

  return res.json({ ok: true });
});

export default router;

