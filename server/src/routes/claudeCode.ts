import { Router } from 'express';
import { rootPath } from '../state';
import {
  ClaudeCodeSubagentRuntime,
  probeClaudeCodeStatus,
} from '../services/subagents/claudeCode';

export interface ClaudeCodeRouterOptions {
  /** Override the `claude` binary path for isolated route tests. */
  executable?: string;
}

export function createClaudeCodeRouter(options: ClaudeCodeRouterOptions = {}) {
  const router = Router();

  router.get('/claude-code/status', async (_req, res) => {
    try {
      const status = await probeClaudeCodeStatus(options.executable);
      return res.json(status);
    } catch (err) {
      return res.status(500).json({
        installed: false,
        executablePath: null,
        onPath: false,
        version: null,
        authenticated: false,
        authMethod: null,
        authDetail: err instanceof Error ? err.message : 'Failed to probe Claude Code CLI status.',
      });
    }
  });

  router.post('/claude-code/test-run', async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const workspacePath = typeof body.workspacePath === 'string' && body.workspacePath.trim()
      ? body.workspacePath.trim()
      : (rootPath || process.cwd());

    const status = await probeClaudeCodeStatus(options.executable);
    if (!status.installed) {
      return res.json({
        ok: false,
        error: status.authDetail,
      });
    }

    const runtime = new ClaudeCodeSubagentRuntime({ executable: options.executable });
    const handle = await runtime.spawn({
      id: `cc-test-${Date.now()}`,
      parentId: 'test',
      rootId: 'test',
      depth: 1,
      summary: 'Claude Code CLI setup check',
      workspacePath,
      provider: 'claude-code',
      model: 'claude-code',
      systemPrompt: 'Respond concisely without modifying any files or running commands.',
      allowedTools: [],
      delegationLevel: 1,
      redactSecrets: true,
      onRpc: async () => ({ content: '', preview: '', error: false }),
    });

    const timeout = setTimeout(() => {
      handle.abort();
    }, 45_000);

    try {
      const result = await handle.sendTurn('Reply with exactly: CLAUDE_OK');
      clearTimeout(timeout);
      if (result.error) {
        return res.json({
          ok: false,
          sessionId: result.claudeSessionId ?? null,
          error: result.error,
        });
      }
      return res.json({
        ok: true,
        sessionId: result.claudeSessionId ?? null,
        response: result.text || 'CLAUDE_OK',
      });
    } catch (err) {
      clearTimeout(timeout);
      return res.json({
        ok: false,
        error: err instanceof Error ? err.message : 'Claude Code test run failed.',
      });
    } finally {
      handle.dispose();
    }
  });

  return router;
}

export default createClaudeCodeRouter();

