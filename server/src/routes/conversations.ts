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
} from '../services/subagents/subagentManager';

export type { ConversationRecord };

interface ConversationRouterOptions {
  /** Override the ~/.iodine directory for isolated route tests. */
  cacheRoot?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Conversation storage failed';
}

export function createConversationsRouter(options: ConversationRouterOptions = {}) {
  const router = Router();
  const cacheRoot = options.cacheRoot;

  router.get('/conversations', (req, res) => {
    const workspacePath = typeof req.query.workspacePath === 'string' ? req.query.workspacePath : undefined;
    if (!workspacePath) return res.json([]);

    try {
      return res.json(listConversations(workspacePath, cacheRoot));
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
    const record = readConversation(workspacePath, id, cacheRoot);
    if (!record) return res.status(404).json({ error: 'Conversation not found' });
    return res.json(record);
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
