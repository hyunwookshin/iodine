import { Router } from 'express';
import {
  type ConversationRecord,
  clearAllConversationsInWorkspace,
  deleteConversationWithDescendants,
  isValidId,
  listConversations,
  parseConversationRecord,
  readConversation,
  saveConversationRecord,
} from '../services/conversationStore';
import {
  cancelAllSubagentsForWorkspace,
  cancelSubagentsForConversation,
  isSubagentActivelyRunning,
} from '../services/subagents/subagentManager';
import { syncClaudeCodeSessionRecord } from '../services/subagents/claudeCode';
import { syncAntigravitySessionRecord } from '../services/subagents/antigravity';

export type { ConversationRecord };

interface ConversationRouterOptions {
  /** Override the ~/.iodine directory for isolated route tests. */
  cacheRoot?: string;
  /** Override ~/.claude/projects for isolated Claude Code transcript sync tests. */
  claudeProjectsDir?: string;
  /** Override ~/.gemini/antigravity-cli/brain for isolated Antigravity transcript sync tests. */
  antigravityBrainDirs?: readonly string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Conversation storage failed';
}

export function createConversationsRouter(options: ConversationRouterOptions = {}) {
  const router = Router();
  const cacheRoot = options.cacheRoot;
  const claudeProjectsDir = options.claudeProjectsDir;
  const antigravityBrainDirs = options.antigravityBrainDirs;

  const syncExternalRecord = (workspacePath: string, record: ConversationRecord, redactSecrets: boolean): ConversationRecord => {
    const isLiveRunning = isSubagentActivelyRunning(workspacePath, record.id);
    const afterClaude = syncClaudeCodeSessionRecord(workspacePath, record, {
      cacheRoot,
      claudeProjectsDir,
      redactSecrets,
      isLiveRunning,
    });
    return syncAntigravitySessionRecord(workspacePath, afterClaude, {
      cacheRoot,
      brainDirs: antigravityBrainDirs,
      redactSecrets,
      isLiveRunning,
    });
  };

  router.get('/conversations', (req, res) => {
    const workspacePath = typeof req.query.workspacePath === 'string' ? req.query.workspacePath : undefined;
    if (!workspacePath) return res.json([]);
    const redactSecrets = req.query.redactSecrets !== 'false';

    try {
      const records = listConversations(workspacePath, cacheRoot).map(record =>
        syncExternalRecord(workspacePath, record, redactSecrets),
      );
      return res.json(records);
    } catch (error) {
      return res.status(500).json({ error: errorMessage(error) });
    }
  });

  router.get('/conversations/:id', (req, res) => {
    const workspacePath = typeof req.query.workspacePath === 'string' ? req.query.workspacePath : undefined;
    const { id } = req.params;
    if (!workspacePath || !isValidId(id)) {
      return res.status(400).json({ error: 'workspacePath and valid id are required' });
    }
    const redactSecrets = req.query.redactSecrets !== 'false';
    const record = readConversation(workspacePath, id, cacheRoot);
    if (!record) return res.status(404).json({ error: 'Conversation not found' });
    return res.json(syncExternalRecord(workspacePath, record, redactSecrets));
  });

  router.post('/conversations', (req, res) => {
    const body = typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
    const workspacePath = typeof body.workspacePath === 'string' ? body.workspacePath : '';

    const record = parseConversationRecord({
      ...body,
      timestamp: body.timestamp ?? Date.now(),
      history: body.history ?? [],
      uiMessages: body.uiMessages ?? [],
    });

    if (!workspacePath || !record) {
      return res.status(400).json({ error: 'workspacePath, valid id, timestamp, history, and uiMessages are required' });
    }

    try {
      saveConversationRecord(workspacePath, record, cacheRoot);
      return res.json({ ok: true });
    } catch (error) {
      return res.status(500).json({ error: errorMessage(error) });
    }
  });

  router.delete('/conversations/:id', (req, res) => {
    const workspacePath = typeof req.query.workspacePath === 'string' ? req.query.workspacePath : undefined;
    if (!workspacePath) return res.status(400).json({ error: 'workspacePath is required' });
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ error: 'valid id is required' });

    try {
      // Stop any active subagent workers first so they cannot recreate deleted JSON files.
      cancelSubagentsForConversation(workspacePath, id);
      deleteConversationWithDescendants(workspacePath, id, cacheRoot);
      return res.json({ ok: true });
    } catch (error) {
      return res.status(500).json({ error: errorMessage(error) });
    }
  });

  router.delete('/conversations', (req, res) => {
    const workspacePath = typeof req.query.workspacePath === 'string' ? req.query.workspacePath : undefined;
    if (!workspacePath) return res.status(400).json({ error: 'workspacePath is required' });

    try {
      cancelAllSubagentsForWorkspace(workspacePath);
      clearAllConversationsInWorkspace(workspacePath, cacheRoot);
      return res.json({ ok: true });
    } catch (error) {
      return res.status(500).json({ error: errorMessage(error) });
    }
  });

  return router;
}

export default createConversationsRouter();
