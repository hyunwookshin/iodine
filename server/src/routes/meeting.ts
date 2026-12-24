import { Router } from 'express';

const router = Router();

// POST /api/meeting/session
// Live Meeting runs on Gemini Live, which has no ephemeral token API: the client connects
// through the /meeting/relay WebSocket, which holds the API key on the server.
router.post('/meeting/session', async (req, res) => {
  const { provider } = req.body as { provider?: string };
  if (!provider) return res.status(400).json({ error: 'Missing provider' });
  if (provider === 'google') return res.json({ provider: 'google', useRelay: true });
  return res.status(400).json({ error: `Provider '${provider}' does not support live meetings` });
});

export default router;
