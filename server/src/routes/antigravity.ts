import { Router } from 'express';
import { rootPath } from '../state';
import {
  AntigravitySubagentRuntime,
  probeAgyStatus,
} from '../services/subagents/antigravity';

export interface AntigravityRouterOptions {
  /** Override the `agy` binary path for isolated route tests. */
  executable?: string;
}

export function createAntigravityRouter(options: AntigravityRouterOptions = {}) {
  const router = Router();

  router.get('/antigravity/status', async (_req, res) => {
    try {
      const status = await probeAgyStatus(options.executable);
      return res.json(status);
    } catch (err) {
      return res.status(500).json({
        installed: false,
        executablePath: null,
        onPath: false,
        version: null,
        authenticated: false,
        authDetail: err instanceof Error ? err.message : 'Failed to probe Antigravity CLI status.',
      });
    }
  });

  router.post('/antigravity/test-run', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const workspacePath = typeof body.workspacePath === 'string' && body.workspacePath.trim()
      ? body.workspacePath.trim()
      : (rootPath || process.cwd());

    const status = await probeAgyStatus(options.executable);
    if (!status.installed) {
      return res.json({
        ok: false,
        error: status.authDetail,
      });
    }

    const runtime = new AntigravitySubagentRuntime({ executable: options.executable });
    const handle = await runtime.spawn({
      id: `agy-test-${Date.now()}`,
      parentId: 'test',
      rootId: 'test',
      depth: 1,
      summary: 'Antigravity CLI setup check',
      workspacePath,
      provider: 'antigravity',
      model: 'antigravity',
      systemPrompt: 'Respond concisely without modifying any files or running commands.',
      allowedTools: [],
      redactSecrets: true,
      onRpc: async () => ({ content: '', preview: '', error: false }),
    });

    const timeout = setTimeout(() => {
      handle.abort();
    }, 45_000);

    try {
      const result = await handle.sendTurn('Reply with exactly: AGY_OK');
      clearTimeout(timeout);
      if (result.error) {
        return res.json({
          ok: false,
          conversationId: result.antigravityConversationId ?? null,
          error: result.error,
        });
      }
      return res.json({
        ok: true,
        conversationId: result.antigravityConversationId ?? null,
        response: result.text || 'AGY_OK',
      });
    } catch (err) {
      clearTimeout(timeout);
      return res.json({
        ok: false,
        error: err instanceof Error ? err.message : 'Antigravity test run failed.',
      });
    } finally {
      handle.dispose();
    }
  });

  return router;
}

export default createAntigravityRouter();

