import { Router } from 'express';
import {
  checkAntigravityQuota,
  checkClaudeCodeQuota,
} from '../services/subagents/quota';

const router = Router();

router.get('/subagents/quota', async (_req, res) => {
  const [antigravity, claudeCode] = await Promise.all([
    checkAntigravityQuota({ forceRefresh: false }),
    checkClaudeCodeQuota({ forceProbe: false }),
  ]);
  res.json({ antigravity, claudeCode });
});

router.post('/subagents/quota/refresh', async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
    probeClaudeCode?: unknown;
  };
  const probeClaudeCode = body.probeClaudeCode === true;
  const [antigravity, claudeCode] = await Promise.all([
    checkAntigravityQuota({ forceRefresh: true }),
    checkClaudeCodeQuota({ forceProbe: probeClaudeCode }),
  ]);
  res.json({ antigravity, claudeCode });
});

export default router;

