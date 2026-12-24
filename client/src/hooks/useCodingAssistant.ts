import { useState, useRef, useCallback, useEffect, useLayoutEffect } from 'react';
import { useSetting } from '../settings/SettingsContext';
import { readRecentProjects } from '../recentProjects';
import { UIMessage, UIBlock, HistoryMessage, ChatAttachment } from '../types';
import type { Provider } from '../providers';
import { fetchOverallDiff } from '../api/files';
import { saveConversation, clearConversations, type ConversationRecord } from '../api/conversations';
import { createEventContextQueue, formatEventContext, type EventContext } from '../utils/eventContextQueue';
import { redactSecrets } from '../utils/redactSecrets';
import { TIMER_SET_EVENT, type TimerSetDetail } from './useConversationTimers';

function uid() {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);
}

/** Prepare UIMessages for disk persistence: clear transient flags. */
function normalizeForSave(msgs: UIMessage[]): UIMessage[] {
  return msgs.map(msg => {
    if (msg.role !== 'assistant') return msg;
    return {
      ...msg,
      isStreaming: false,
      blocks: msg.blocks.map(block => {
        if (block.type === 'tool') return { ...block, pending: false };
        if ((block.type === 'command-approval' || block.type === 'web-approval') && block.status === 'pending') {
          return { ...block, status: 'rejected' as const };
        }
        // Proactive context lives in memory only, so an ack after reload would be empty.
        if (block.type === 'acknowledge' && block.status === 'pending') {
          return { ...block, status: 'dismissed' as const };
        }
        return block;
      }),
    };
  });
}

// Go directly to the Express server for SSE requests rather than through the Vite proxy.
// Vite's dev proxy (http-proxy) closes its connection to the backend shortly after
// forwarding the first SSE chunk — the browser's stream stays open on Vite's side but
// the Express res.on('close') fires, so the agent loop aborts before calling the API.
// Express already has CORS configured for localhost:5173, so cross-origin works fine.
// Non-streaming endpoints (/api/files/*, /api/agent/status) still go through the proxy.
const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';
const FAST_API_BASE = 'http://localhost:8000'

export function useCodingAssistant(
  provider: Provider,
  model: string,
  workspacePath: string | null,
  onNavigateToLine?: (filePath: string, line: number, endLine?: number, startCol?: number, endCol?: number) => void,
  onWatchTrigger?: () => void,
  onAssistantReply?: (text: string, hadToolUse: boolean) => void,
  onFileTreeRefresh?: () => void,
  onSummaryRequest?: (filePath: string) => void,
  redactSecretsEnabled: boolean = true,
  suspendQueue = false,
) {
  type PendingChat = { id: string; generation: number; args: Parameters<typeof sendMessage> };
  const [queue, setQueue] = useState<{ items: PendingChat[]; paused: boolean }>({ items: [], paused: false });
  const pauseQueue = useCallback(() => {
    setQueue(q => q.items.length ? { ...q, paused: true } : q);
  }, []);
  const [uiMessages, setUiMessages] = useState<UIMessage[]>([]);
  const [history, setHistory] = useState<HistoryMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isWatching, setIsWatching] = useState(false);
  const [conversationPersistenceError, setConversationPersistenceError] = useState<string | null>(null);
  const [canRetryConversationSave, setCanRetryConversationSave] = useState(false);
  const [conversationSaveRevision, setConversationSaveRevision] = useState(0);

  // Keep a ref to the latest callback so sendMessage's useCallback closure
  // never goes stale (onNavigateToLine is not in the dependency array).
  const onNavigateToLineRef = useRef(onNavigateToLine);
  onNavigateToLineRef.current = onNavigateToLine;

  const onSummaryRequestRef = useRef(onSummaryRequest);
  onSummaryRequestRef.current = onSummaryRequest;

  const onWatchTriggerRef = useRef(onWatchTrigger);
  onWatchTriggerRef.current = onWatchTrigger;

  const onAssistantReplyRef = useRef(onAssistantReply);
  onAssistantReplyRef.current = onAssistantReply;

  const onFileTreeRefreshRef = useRef(onFileTreeRefresh);
  onFileTreeRefreshRef.current = onFileTreeRefresh;

  // Ref so toggling the setting takes effect without rebuilding sendMessage.
  const redactSecretsEnabledRef = useRef(redactSecretsEnabled);
  redactSecretsEnabledRef.current = redactSecretsEnabled;

  // Tracks whether any tool was called in the current turn; reset at start of sendMessage.
  const toolUsedInTurnRef = useRef(false);

  // Refs that accumulate text/thought tokens between animation frames.
  // Prevents per-token re-renders when providers like OpenAI stream very fast.
  const textBufRef = useRef('');
  const thoughtBufRef = useRef('');
  const rafRef = useRef<number | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const watchControllerRef = useRef<AbortController | null>(null);

  // Accumulates all text_delta text for the current send (reset at start of sendMessage).
  // Used to capture final text synchronously in the done handler without reading React state.
  const streamingTextRef = useRef('');

  // Stable conversation ID for the current session. Reset on clearMessages / set on loadConversation.
  const conversationIdRef = useRef<string>(uid());
  const [activeConversationId, setActiveConversationId] = useState<string>(() => conversationIdRef.current);
  const [liveSubagents, setLiveSubagents] = useState<Record<string, ConversationRecord>>({});
  /** When the last update for each subagent arrived, so the chat can tell working from stalled. */
  const [subagentUpdatedAt, setSubagentUpdatedAt] = useState<Record<string, number>>({});
  // Session-only: never create a project-wide rule for Approve All.
  const approvedChats = useRef(new Set<string>());
  const [autoApproveCommands] = useSetting('assistant.autoApproveCommands');
  const [subagentDelegationLevel] = useSetting('assistant.subagentDelegationLevel');
  const [subagentMaxDepth] = useSetting('assistant.subagentMaxDepth');
  const [subagentMaxCount] = useSetting('assistant.subagentMaxCount');
  const [subagentModels] = useSetting('assistant.subagentModels');
  const [optimizeSubscriptionUsage] = useSetting('assistant.optimizeSubscriptionUsage');
  const [subagentRoles] = useSetting('assistant.subagentRoles');
  // An existing stream must respect permission changes before the next command.
  const globalApproval = useRef(autoApproveCommands);
  useLayoutEffect(() => {
    globalApproval.current = autoApproveCommands;
  }, [autoApproveCommands]);
  const subagentConfigRef = useRef({
    delegationLevel: subagentDelegationLevel,
    maxDepth: subagentMaxDepth,
    maxSubagents: subagentMaxCount,
    allowedModels: subagentModels,
    optimizeSubscriptionUsage,
    roles: subagentRoles,
  });
  subagentConfigRef.current = {
    delegationLevel: subagentDelegationLevel,
    maxDepth: subagentMaxDepth,
    maxSubagents: subagentMaxCount,
    allowedModels: subagentModels,
    optimizeSubscriptionUsage,
    roles: subagentRoles,
  };
  const sessionGenerationRef = useRef(0);
  const previousWorkspacePathRef = useRef(workspacePath);

  type PendingConversationSave = {
    workspacePath: string;
    conversationId: string;
    generation: number;
    history: HistoryMessage[];
  };
  const pendingSaveRef = useRef<PendingConversationSave | null>(null);
  const failedSaveRef = useRef<PendingConversationSave | null>(null);
  const pendingProactiveContextRef = useRef<(() => Promise<string>) | null>(null);
  const hasSummaryRef = useRef(false);
  const hasIconRef = useRef(false);
  const summaryRef = useRef<string | undefined>(undefined);
  const iconRef = useRef<string | undefined>(undefined);
  const eventContextQueueRef = useRef(createEventContextQueue());
  const armedReplyRef = useRef<string | null>(null);

  // Keep workspacePath current without adding it to sendMessage's dependency array.
  const workspacePathRef = useRef(workspacePath);
  workspacePathRef.current = workspacePath;

  // Mirror history/uiMessages state so stable callbacks can read the current value.
  const historyRef = useRef(history);
  historyRef.current = history;
  const uiMessagesRef = useRef(uiMessages);
  uiMessagesRef.current = uiMessages;

  // A conversation belongs to exactly one workspace. Reset all in-memory
  // session state when that scope changes so history cannot cross projects.
  useEffect(() => {
    if (previousWorkspacePathRef.current === workspacePath) return;
    previousWorkspacePathRef.current = workspacePath;
    setQueue({ items: [], paused: false });
    sessionGenerationRef.current += 1;
    abortControllerRef.current?.abort();
    watchControllerRef.current?.abort();
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    textBufRef.current = '';
    thoughtBufRef.current = '';
    pendingProactiveContextRef.current = null;
    armedReplyRef.current = null;
    hasSummaryRef.current = false;
    hasIconRef.current = false;
    summaryRef.current = undefined;
    iconRef.current = undefined;
    pendingSaveRef.current = null;
    failedSaveRef.current = null;
    conversationIdRef.current = uid();
    setActiveConversationId(conversationIdRef.current);
    setLiveSubagents({});
    setSubagentUpdatedAt({});
    setIsLoading(false);
    setIsWatching(false);
    setConversationPersistenceError(null);
    setCanRetryConversationSave(false);
    setUiMessages([]);
    setHistory([]);
  }, [workspacePath]);

  // Persist only after the completed assistant message has committed to React
  // state. Clearing the pending ref before awaiting makes this safe when
  // StrictMode runs effects more than once in development.
  useEffect(() => {
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    if (pending.generation !== sessionGenerationRef.current) return;

    const record: ConversationRecord = {
      id: pending.conversationId,
      timestamp: Date.now(),
      history: pending.history,
      uiMessages: normalizeForSave(uiMessages),
      // Carry the summary & icon forward so later saves don't wipe the recent-list label.
      ...(summaryRef.current ? { summary: summaryRef.current } : {}),
      ...(iconRef.current ? { icon: iconRef.current } : {}),
    };
    void saveConversation(pending.workspacePath, record)
      .then(() => {
        if (pending.generation !== sessionGenerationRef.current) return;
        failedSaveRef.current = null;
        setConversationPersistenceError(null);
        setCanRetryConversationSave(false);
        setConversationSaveRevision(revision => revision + 1);
      })
      .catch(error => {
        if (pending.generation !== sessionGenerationRef.current) return;
        failedSaveRef.current = pending;
        setCanRetryConversationSave(true);
        setConversationPersistenceError(error instanceof Error ? error.message : 'Failed to save conversation');
      });
  // uiMessages is listed so the effect reads committed state: the done handler
  // calls setUiMessages and setConversationSaveRevision in the same React batch,
  // so when this effect fires the completed message is already in uiMessages.
  // Runs during streaming are no-ops — pendingSaveRef is null until the reply
  // finishes, so the null guard at the top exits immediately every time.
  }, [conversationSaveRevision, uiMessages]);

  /** Show a transient "working…" assistant bubble; returns its id so injectProactiveMessage can replace it. */
  const showPendingProactive = useCallback((message: string): string => {
    const id = uid();
    setUiMessages(prev => [...prev, {
      id,
      role: 'assistant',
      blocks: [{ type: 'text', content: message }],
      isStreaming: true,
      timestamp: Date.now(),
    }]);
    return id;
  }, []);

  const injectProactiveMessage = useCallback((message: string, collectContext: () => Promise<string>, extraBlocks: UIBlock[] = [], replaceId?: string) => {
    const proactiveMsg: UIMessage = {
      id: uid(),
      role: 'assistant',
      blocks: [{ type: 'text', content: message }, ...extraBlocks],
      isStreaming: false,
      timestamp: Date.now(),
    };
    setUiMessages(prev => {
      const idx = replaceId ? prev.findIndex(m => m.id === replaceId) : -1;
      if (idx === -1) return [...prev, proactiveMsg];
      const next = [...prev];
      next[idx] = proactiveMsg;
      return next;
    });
    pendingProactiveContextRef.current = collectContext;

    // Persist the injected message so it survives a page reload.
    const ws = workspacePathRef.current;
    if (ws) {
      pendingSaveRef.current = {
        workspacePath: ws,
        conversationId: conversationIdRef.current,
        generation: sessionGenerationRef.current,
        history: historyRef.current,
      };
      setConversationSaveRevision(r => r + 1);
    }
  }, []);

  /** Set every acknowledge block matching `from` to `to` (optionally only in one message). */
  const setAcknowledgeStatus = useCallback((from: 'pending', to: 'done' | 'dismissed', msgId?: string) => {
    setUiMessages(prev => prev.map(msg => {
      if (msg.role !== 'assistant' || (msgId && msg.id !== msgId)) return msg;
      if (!msg.blocks.some(b => b.type === 'acknowledge' && b.status === from)) return msg;
      return {
        ...msg,
        blocks: msg.blocks.map(b =>
          b.type === 'acknowledge' && b.status === from ? { ...b, status: to } : b),
      };
    }));
  }, []);

  const markAcknowledged = useCallback((msgId: string) => {
    setAcknowledgeStatus('pending', 'done', msgId);
  }, [setAcknowledgeStatus]);

  const sendApproval = useCallback(async (id: string, approved: boolean, scope?: 'exact' | 'directory' | 'similar' | 'chat') => {
    if (scope === 'chat') {
      if (approved) approvedChats.current.add(conversationIdRef.current);
      scope = undefined;
    }
    // Update block status immediately so buttons disappear
    setUiMessages(prev => prev.map(msg => {
      if (msg.role !== 'assistant') return msg;
      return {
        ...msg,
        blocks: msg.blocks.map(b =>
          b.type === 'command-approval' && b.id === id
            ? { ...b, status: (approved ? 'approved' : 'rejected') as 'approved' | 'rejected' }
            : b
        ),
      };
    }));
    try {
      await fetch(`${API_BASE}/api/agent/terminal/approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, approved, remember: scope !== undefined, scope }),
      });
    } catch {
      // timeout on server will reject automatically
    }
  }, []);

  /** One-time approval for web_fetch requests (strictly separate from terminal approvals). */
  const sendWebApproval = useCallback(async (id: string, approved: boolean) => {
    setUiMessages(prev => prev.map(msg => {
      if (msg.role !== 'assistant') return msg;
      return {
        ...msg,
        blocks: msg.blocks.map(b =>
          b.type === 'web-approval' && b.id === id
            ? { ...b, status: (approved ? 'approved' : 'rejected') as 'approved' | 'rejected' }
            : b
        ),
      };
    }));
    try {
      await fetch(`${API_BASE}/api/agent/web-fetch/approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, approved }),
      });
    } catch {
      // timeout on server will reject automatically
    }
  }, []);

  const stopExecution = useCallback((source: 'stop_button' | 'microphone' = 'stop_button') => {
    const controller = abortControllerRef.current ?? watchControllerRef.current;
    if (!controller || controller.signal.aborted) return;

    eventContextQueueRef.current.enqueue({
      id: uid(),
      type: 'user_interrupted',
      source,
      timestamp: Date.now(),
      summary: source === 'microphone'
        ? 'The user interrupted the previous response using the microphone.'
        : 'The user stopped the previous response.',
      state: 'paused',
      guidance: 'IMPORTANT: You MUST acknowledge the interruption when natural—for example, that the user may want to change direction, refine the request, or ask something before continuing. Do not use a canned acknowledgment or assume why they interrupted. Address the new message directly. Resume, adapt, or abandon the prior task when their intent is clear; clarify only when ambiguous, but do acknowledge at all times.',
    });
    controller.abort();
  }, []);

  useEffect(() => () => {
    sessionGenerationRef.current += 1;
    pendingSaveRef.current = null;
    failedSaveRef.current = null;
    abortControllerRef.current?.abort();
    watchControllerRef.current?.abort();
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
  }, []);

  // ── Progress Watch ────────────────────────────────────────────────────────────

  // Stream the AI progress-check response as a new assistant message.
  const runProgressCheck = useCallback(async (
    previousReply: string,
    diffs: string[],
    watchController: AbortController,
  ) => {
    const watchGeneration = sessionGenerationRef.current;
    let completed = false;
    const assistantId = uid();
    const assistantMsg: UIMessage = { id: assistantId, role: 'assistant', blocks: [], isStreaming: true, timestamp: Date.now() };

    setUiMessages(prev => [...prev, assistantMsg]);
    setIsLoading(true);
    onWatchTriggerRef.current?.(); // bell + pulse

    const updateWatchMsg = (updater: (msg: UIMessage & { role: 'assistant' }) => UIMessage) => {
      if (watchGeneration !== sessionGenerationRef.current) return;
      setUiMessages(prev => prev.map(m =>
        m.id === assistantId && m.role === 'assistant'
          ? updater(m as UIMessage & { role: 'assistant' })
          : m
      ));
    };

    let watchText = '';

    try {
      const response = await fetch(`${API_BASE}/api/proactive/watch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previousReply, diffSnapshots: diffs, model, provider: provider.id }),
        signal: watchController.signal,
      });

      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        if (watchGeneration !== sessionGenerationRef.current) return;
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        const chunks = buf.split('\n\n');
        buf = chunks.pop() ?? '';

        for (const chunk of chunks) {
          if (!chunk.trim()) continue;
          const lines = chunk.split('\n');
          let eventName = '';
          let dataStr = '';
          for (const line of lines) {
            if (line.startsWith('event: ')) eventName = line.slice(7).trim();
            else if (line.startsWith('data: ')) dataStr = line.slice(6).trim();
          }
          if (!eventName || !dataStr) continue;

          let payload: Record<string, unknown>;
          try { payload = JSON.parse(dataStr); } catch { continue; }

          if (eventName === 'text_delta') {
            const text = payload.text as string;
            watchText += text;
            updateWatchMsg(msg => {
              const blocks = [...msg.blocks];
              const last = blocks[blocks.length - 1];
              if (last?.type === 'text') {
                blocks[blocks.length - 1] = { ...last, content: last.content + text } as UIBlock;
              } else {
                blocks.push({ type: 'text', content: text } as UIBlock);
              }
              return { ...msg, blocks };
            });
          } else if (eventName === 'done') {
            completed = true;
            updateWatchMsg(msg => {
              setHistory(h => [...h, { role: 'assistant', content: watchText }]);
              return { ...msg, isStreaming: false };
            });
          } else if (eventName === 'error') {
            updateWatchMsg(msg => ({
              ...msg,
              isStreaming: false,
              blocks: [...msg.blocks, { type: 'text', content: `Error: ${payload.message as string}` }],
            }));
          }
        }
      }
    } catch {
      // Aborted or network error — remove the placeholder if empty, else mark done.
      setUiMessages(prev => {
        const msg = prev.find(m => m.id === assistantId && m.role === 'assistant') as (UIMessage & { role: 'assistant' }) | undefined;
        if (!msg) return prev;
        const hasContent = msg.blocks.some(b => 'content' in b && typeof (b as { content?: string }).content === 'string' && (b as { content: string }).content.trim().length > 0);
        if (!hasContent) return prev.filter(m => m.id !== assistantId);
        return prev.map(m => m.id === assistantId ? { ...m, isStreaming: false } : m);
      });
    } finally {
      if (watchGeneration === sessionGenerationRef.current) {
        if (!completed || watchController.signal.aborted) pauseQueue();
        setIsLoading(false);
      }
    }
  }, [model, provider, pauseQueue]);

  // Stored in a ref so startProgressWatch (stable deps) always calls the latest version.
  const runProgressCheckRef = useRef(runProgressCheck);
  runProgressCheckRef.current = runProgressCheck;

  // Capture three git diff snapshots at 5, 15, and 30 seconds, then fire the progress check.
  const startProgressWatch = useCallback(async (previousReply: string) => {
    watchControllerRef.current?.abort();
    const controller = new AbortController();
    watchControllerRef.current = controller;
    setIsWatching(true);

    const diffs: string[] = [];
    // Snapshots are taken at 5s, 15s, and 30s after the AI reply.
    // Intervals between captures: 5s → 10s → 15s.
    const INTERVALS = [5_000, 10_000, 15_000];

    try {
      for (const delay of INTERVALS) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, delay);
          const onAbort = () => { clearTimeout(t); reject(new DOMException('watch aborted', 'AbortError')); };
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        if (controller.signal.aborted) return;
        try {
          const { diff } = await fetchOverallDiff();
          diffs.push(diff);
        } catch {
          diffs.push('');
        }
      }

      if (controller.signal.aborted) return;

      // Only fire if the user actually made changes
      const hasDiff = diffs.some(d => d.trim().length > 0);
      if (!hasDiff) return;

      await runProgressCheckRef.current(previousReply, diffs, controller);
    } catch {
      // Silently stop on abort or unexpected error
    } finally {
      if (watchControllerRef.current === controller) watchControllerRef.current = null;
      setIsWatching(false);
    }
  }, []); // stable — only reads from refs and setState

  // Stored in a ref so the done handler inside sendMessage can call the latest version.
  const startProgressWatchRef = useRef(startProgressWatch);
  startProgressWatchRef.current = startProgressWatch;

  // Called when the user types in the editor. If a reply is armed, starts the watch window.
  const notifyEditorActivity = useCallback(() => {
    const reply = armedReplyRef.current;
    if (!reply) return;
    armedReplyRef.current = null;
    void startProgressWatchRef.current(reply);
  }, []); // stable — only reads refs

  // ── sendMessage ───────────────────────────────────────────────────────────────

  const sendMessage = useCallback(async (text: string, activeFilePath?: string | null, editorContext?: string | null, contextPaths?: string[], tutorMode?: boolean, fresh?: boolean, extraContext?: string | null, attachments?: ChatAttachment[]) => {
    const hasAttachments = Boolean(attachments && attachments.length > 0);
    if ((!text.trim() && !hasAttachments) || isLoading) return;

    const sendWorkspacePath = workspacePathRef.current;
    const sendConversationId = conversationIdRef.current;
    const sendGeneration = sessionGenerationRef.current;
    let completed = false;
    let failed = false;

    // Cancel any in-progress watch and clear any armed reply before starting a new message.
    armedReplyRef.current = null;
    watchControllerRef.current?.abort();
    setIsWatching(false);
    streamingTextRef.current = '';
    toolUsedInTurnRef.current = false;

    const redact = redactSecretsEnabledRef.current;
    const sanitizedAttachments = hasAttachments
      ? attachments!.map(att => (redact && att.kind === 'text' ? { ...att, data: redactSecrets(att.data) } : att))
      : undefined;

    const userMsg: UIMessage = {
      id: uid(),
      role: 'user',
      content: text,
      timestamp: Date.now(),
      ...(sanitizedAttachments?.length ? { attachments: sanitizedAttachments } : {}),
    };
    const assistantId = uid();
    const assistantMsg: UIMessage = { id: assistantId, role: 'assistant', blocks: [], isStreaming: true, timestamp: Date.now() };

    // Reserve the turn before context collection can yield to another submission.
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsLoading(true);

    // Collect proactive context if a signal fired before this message.
    // Injected into the API content only — the UI shows only the user's typed text.
    const collectProactive = pendingProactiveContextRef.current;
    pendingProactiveContextRef.current = null;
    // Context is consumed by this message, so any remaining Acknowledge button is moot.
    // (The Acknowledge handler marks its own block 'done' before calling sendMessage.)
    setAcknowledgeStatus('pending', 'dismissed');
    let proactiveContext = '';
    if (collectProactive) {
      try { proactiveContext = await collectProactive(); } catch { /* ignore — context is best-effort */ }
    }

    if (sendGeneration !== sessionGenerationRef.current) return;

    const pendingEvents = eventContextQueueRef.current.snapshot();
    const eventContext = formatEventContext(pendingEvents);

    let apiContent = text;
    if (eventContext) {
      apiContent = `${eventContext}\n\n---\n${apiContent}`;
    }
    if (proactiveContext) {
      apiContent = `**Context at the time of the assistant's proactive message (for reference only — respond conversationally, do not call any tools):**\n${proactiveContext}\n\n---\n${apiContent}`;
    }
    if (contextPaths && contextPaths.length > 0) {
      apiContent += `\n\n---\n**Relevant paths hint** (check these paths first when looking for relevant code):\n${contextPaths.map(p => `- \`${p}\``).join('\n')}`;
    }
    if (editorContext) {
      apiContent += `\n\n---\n**User Visual Context** (currently visible in editor):\n\`\`\`\n${editorContext}\n\`\`\``;
    }
    if (extraContext) {
      apiContent += `\n\n---\n${extraContext}`;
    }
    // Firewall: mask secrets from every client-side source before it reaches the AI.
    if (redact) {
      apiContent = redactSecrets(apiContent);
    }
    const newHistory: HistoryMessage[] = [
      ...(fresh ? [] : history),
      {
        role: 'user',
        content: apiContent,
        ...(sanitizedAttachments?.length ? { attachments: sanitizedAttachments } : {}),
      },
    ];
    setUiMessages(fresh ? [userMsg, assistantMsg] : (prev => [...prev, userMsg, assistantMsg]));
    setHistory(newHistory);

    try {
      let modelToUse = model;
      if (model === 'dynamic' && provider.id === 'openai') {
        try {
          const routeResponse = await fetch(`${FAST_API_BASE}/api/route`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              prompt: newHistory.map(({ role, content }) => ({ role, content })),
              models: provider.models,
            }),
            signal: controller.signal,
          });
          if (routeResponse.ok) {
            const routeData = await routeResponse.json();
            modelToUse = routeData.selected_model.id;
          } else {
            modelToUse = provider.models[0]?.id ?? model;
          }
        } catch {
          // Routing service unavailable — fall back to first model
          modelToUse = provider.models[0]?.id ?? model;
        }
      }

      const projectPaths = readRecentProjects().filter(p => p !== sendWorkspacePath);
      const recentProjects = projectPaths.map(p => {
        const name = p.split(/[\\/]/).slice(-2).join('/');
        return redact ? redactSecrets(name) : name;
      });
      let pendingProject: string | undefined;
      const autoApproveAll = globalApproval.current === true || approvedChats.current.has(sendConversationId);
      const response = await fetch(`${API_BASE}/api/agent/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recentProjects,
          messages: newHistory,
          model: modelToUse,
          provider: provider.id,
          activeFile: activeFilePath ?? null,
          tutorMode: tutorMode ?? false,
          redactSecrets: redact,
          conversationId: sendConversationId,
          autoApproveAll,
          subagentConfig: subagentConfigRef.current,
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }

      eventContextQueueRef.current.consume(pendingEvents.map(event => event.id));

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const updateAssistant = (updater: (msg: UIMessage & { role: 'assistant' }) => UIMessage) => {
        if (sendGeneration !== sessionGenerationRef.current) return;
        setUiMessages(prev => prev.map(m =>
          m.id === assistantId && m.role === 'assistant'
            ? updater(m as UIMessage & { role: 'assistant' })
            : m
        ));
      };

      // Drain both text/thought buffers into state in one React update.
      // Called either by RAF (at most once per frame) or synchronously before
      // structural events (tool_call, done, etc.) to preserve block ordering.
      const flushBufs = () => {
        rafRef.current = null;
        if (sendGeneration !== sessionGenerationRef.current) return;
        const txt = textBufRef.current;
        const tht = thoughtBufRef.current;
        textBufRef.current = '';
        thoughtBufRef.current = '';
        if (!txt && !tht) return;
        updateAssistant(msg => {
          const blocks = [...msg.blocks];
          // thoughts always precede answer text, so flush thought first
          for (const [buf, blockType] of [[tht, 'thought'], [txt, 'text']] as [string, 'thought' | 'text'][]) {
            if (!buf) continue;
            const last = blocks[blocks.length - 1];
            if (last?.type === blockType) {
              blocks[blocks.length - 1] = { ...last, content: last.content + buf } as UIBlock;
            } else {
              blocks.push({ type: blockType, content: buf } as UIBlock);
            }
          }
          return { ...msg, blocks };
        });
      };

      // Cancel any pending RAF and flush synchronously — call before every
      // non-text event so that block ordering in the UI stays correct.
      const flushNow = () => {
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
        flushBufs();
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';

        for (const chunk of chunks) {
          if (sendGeneration !== sessionGenerationRef.current) return;
          if (!chunk.trim()) continue;

          const lines = chunk.split('\n');
          let eventName = '';
          let dataStr = '';

          for (const line of lines) {
            if (line.startsWith('event: ')) eventName = line.slice(7).trim();
            else if (line.startsWith('data: ')) dataStr = line.slice(6).trim();
          }

          if (!eventName || !dataStr) continue;

          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataStr);
          } catch {
            continue;
          }

          if (eventName === 'open_file') {
            const filePath = payload.path as string;
            const line = payload.line as number;
            const endLine = payload.endLine as number | undefined;
            const startCol = payload.startCol as number | undefined;
            const endCol = payload.endCol as number | undefined;
            if (filePath) {
              onNavigateToLineRef.current?.(filePath, line, endLine, startCol, endCol);
            }
          } else if (eventName === 'timer_set') {
            if (typeof payload.id === 'string' && typeof payload.seconds === 'number' && typeof payload.note === 'string') {
              const detail: TimerSetDetail = {
                id: payload.id,
                seconds: payload.seconds,
                note: payload.note,
                conversationId: sendConversationId,
                workspacePath: sendWorkspacePath,
              };
              window.dispatchEvent(new CustomEvent(TIMER_SET_EVENT, { detail }));
            }
          } else if (eventName === 'plan_updated') {
            window.dispatchEvent(new CustomEvent('iodine:plan', { detail: payload }));
          } else if (eventName === 'subagent_update') {
            const subRecord = payload as unknown as ConversationRecord;
            if (subRecord && typeof subRecord.id === 'string') {
              setLiveSubagents(prev => ({ ...prev, [subRecord.id]: subRecord }));
              setSubagentUpdatedAt(prev => ({ ...prev, [subRecord.id]: Date.now() }));
            }
          } else if (eventName === 'switch_project') {
            const index = payload.index;
            if (typeof index === 'number' && Number.isInteger(index)) pendingProject = projectPaths[index - 1];
          } else if (eventName === 'invoke_summary') {
            const filePath = payload.path as string;
            if (filePath) onSummaryRequestRef.current?.(filePath);
          } else if (eventName === 'git_commit_compose') {
            const message = payload.message as string;
            if (message) {
              window.dispatchEvent(new CustomEvent('iodine:git-commit-compose', { detail: { message } }));
            }
          } else if (eventName === 'text_delta') {
            const text = payload.text as string;
            // Buffer for animation-frame batching
            textBufRef.current += text;
            // Also accumulate in streamingTextRef so done handler can capture full text
            streamingTextRef.current += text;
            if (rafRef.current === null) rafRef.current = requestAnimationFrame(flushBufs);
          } else if (eventName === 'thought_delta') {
            thoughtBufRef.current += payload.text as string;
            if (rafRef.current === null) rafRef.current = requestAnimationFrame(flushBufs);
          } else if (eventName === 'tool_call') {
            flushNow();
            toolUsedInTurnRef.current = true;
            const toolBlock: UIBlock = {
              type: 'tool',
              id: payload.id as string,
              name: payload.name as string,
              input: payload.input as Record<string, unknown>,
              pending: true,
            };
            updateAssistant(msg => ({ ...msg, blocks: [...msg.blocks, toolBlock] }));
          } else if (eventName === 'command_approval') {
            flushNow();
            const approvalBlock: UIBlock = {
              type: 'command-approval',
              id: payload.id as string,
              command: payload.command as string,
              reason: payload.reason as string,
              cwd: payload.cwd as string | null,
              longRunning: payload.longRunning as boolean,
              status: payload.autoApproved ? 'approved' : 'pending',
              output: '',
              rememberLabel: (payload.rememberLabel as string | null) ?? null,
              directoryLabel: (payload.directoryLabel as string | null) ?? null,
              similarLabel: (payload.similarLabel as string | null) ?? null,
              similarRuleLabel: (payload.similarRuleLabel as string | null) ?? null,
              autoApproved: payload.autoApproved === true,
              autoApprovalReason: (payload.autoApprovalReason as string | null) ?? null,
            };
            const approveGlobally = globalApproval.current === true;
            const approveForChat = !payload.autoApproved && (approveGlobally || approvedChats.current.has(sendConversationId))
              && sendConversationId === conversationIdRef.current && !controller.signal.aborted;
            if (approveForChat) {
              approvalBlock.autoApproved = true;
              approvalBlock.autoApprovalReason = approveGlobally
                ? 'Terminal commands are auto-approved in all chats.'
                : 'Approve All is enabled for this chat.';
            }
            updateAssistant(msg => ({ ...msg, blocks: [...msg.blocks, approvalBlock] }));
            if (approveForChat) void sendApproval(approvalBlock.id, true);
          } else if (eventName === 'web_approval') {
            flushNow();
            // Never auto-approved by terminal approval settings — always requires explicit one-time click.
            const webApprovalBlock: UIBlock = {
              type: 'web-approval',
              id: payload.id as string,
              url: payload.url as string,
              status: 'pending',
            };
            updateAssistant(msg => ({ ...msg, blocks: [...msg.blocks, webApprovalBlock] }));
          } else if (eventName === 'web_source') {
            flushNow();
            const sourceUrl = payload.url as string;
            const sourceToolCallId = (payload.toolCallId as string) ?? '';
            if (sourceUrl) {
              updateAssistant(msg => {
                const alreadyExists = msg.blocks.some(
                  b => b.type === 'web-source' && b.url === sourceUrl && b.toolCallId === sourceToolCallId,
                );
                if (alreadyExists) return msg;
                return {
                  ...msg,
                  blocks: [...msg.blocks, { type: 'web-source', url: sourceUrl, toolCallId: sourceToolCallId }],
                };
              });
            }
          } else if (eventName === 'command_output') {
            const { id, data } = payload as { id: string; stream: string; data: string };
            updateAssistant(msg => ({
              ...msg,
              blocks: msg.blocks.map(b =>
                b.type === 'command-approval' && b.id === id
                  ? { ...b, output: b.output + data }
                  : b
              ),
            }));
          } else if (eventName === 'tool_result') {
            flushNow();
            const toolUseId = payload.tool_use_id as string;
            const succeeded = !payload.error;
            let completedToolName: string | undefined;
            updateAssistant(msg => ({
              ...msg,
              blocks: msg.blocks.map(b => {
                if (b.type !== 'tool' || b.id !== toolUseId) return b;
                completedToolName = b.name;
                return { ...b, result: payload.preview as string, error: payload.error as boolean, pending: false };
              }),
            }));
            if (succeeded && completedToolName === 'write_file') {
              onFileTreeRefreshRef.current?.();
            }
          } else if (eventName === 'done') {
            flushNow();
            const capturedText = streamingTextRef.current;
            const finalHistory: HistoryMessage[] = [...newHistory, { role: 'assistant', content: capturedText }];
            updateAssistant(msg => ({ ...msg, isStreaming: false }));
            setHistory(finalHistory);
            completed = !pendingProject;
            if (sendWorkspacePath && capturedText.trim()) {
              pendingSaveRef.current = {
                workspacePath: sendWorkspacePath,
                conversationId: sendConversationId,
                generation: sendGeneration,
                history: finalHistory,
              };
              setConversationSaveRevision(revision => revision + 1);

              // After the 3rd assistant reply (or on the next reply of an older summarized thread
              // missing an icon), generate a summary and/or icon in the background and re-save
              // without overwriting an existing summary.
              const assistantCount = finalHistory.filter(m => m.role === 'assistant').length;
              if ((assistantCount >= 3 || hasSummaryRef.current) && !(hasSummaryRef.current && hasIconRef.current)) {
                void (async () => {
                  try {
                    const resp = await fetch(`${API_BASE}/api/proactive/conversation-summary`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        history: finalHistory.map(m => ({
                          role: m.role,
                          content: m.content || (m.attachments?.map(a => `[Attached ${a.name}]`).join(' ') ?? ''),
                        })),
                        provider: provider.id,
                        model,
                      }),
                    });
                    if (!resp.ok || sendGeneration !== sessionGenerationRef.current) return;
                    const { summary, icon } = await resp.json() as { summary: string | null; icon?: string | null };
                    const nextSummary = summaryRef.current || summary || undefined;
                    const parsedIcon = typeof icon === 'string' && icon.trim() ? icon.trim() : undefined;
                    const nextIcon = iconRef.current || parsedIcon;
                    if (!nextSummary && !nextIcon) return;
                    if (nextSummary) {
                      hasSummaryRef.current = true;
                      summaryRef.current = nextSummary;
                    }
                    if (nextIcon) {
                      hasIconRef.current = true;
                      iconRef.current = nextIcon;
                    }
                    await saveConversation(sendWorkspacePath, {
                      id: sendConversationId,
                      timestamp: Date.now(),
                      history: finalHistory,
                      uiMessages: normalizeForSave(uiMessagesRef.current),
                      ...(nextSummary ? { summary: nextSummary } : {}),
                      ...(nextIcon ? { icon: nextIcon } : {}),
                    });
                    setConversationSaveRevision(r => r + 1);
                  } catch { /* best effort — summary is optional */ }
                })();
              }
            }
            // Notify expansion hook so it can grow/shrink the right panel.
            onAssistantReplyRef.current?.(capturedText, toolUsedInTurnRef.current);
            // Arm the watch — it will start when the user next types in the editor.
            if (capturedText.trim()) {
              armedReplyRef.current = capturedText;
            }
            if (pendingProject && !controller.signal.aborted && sendGeneration === sessionGenerationRef.current && workspacePathRef.current === sendWorkspacePath) {
              window.dispatchEvent(new CustomEvent('iodine:switch-project', { detail: pendingProject }));
              pendingProject = undefined;
            }
          } else if (eventName === 'error') {
            failed = true;
            pendingProject = undefined;
            flushNow();
            const errText = payload.message as string;
            updateAssistant(msg => ({
              ...msg,
              isStreaming: false,
              blocks: [...msg.blocks, { type: 'text', content: `Error: ${errText}` }],
            }));
          }
        }
      }
    } catch (err) {
      if (sendGeneration !== sessionGenerationRef.current) return;
      if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
      const bufferedText = textBufRef.current;
      const bufferedThought = thoughtBufRef.current;
      textBufRef.current = '';
      thoughtBufRef.current = '';
      const stopped = controller.signal.aborted;
      const errText = err instanceof Error ? err.message : 'Unknown error';
      setUiMessages(prev => {
        const next = prev.map(m => {
          if (m.id !== assistantId || m.role !== 'assistant') return m;
          const blocks = [...m.blocks];
          for (const [content, type] of [[bufferedThought, 'thought'], [bufferedText, 'text']] as [string, 'thought' | 'text'][]) {
            if (!content) continue;
            const last = blocks[blocks.length - 1];
            if (last?.type === type) blocks[blocks.length - 1] = { ...last, content: last.content + content } as UIBlock;
            else blocks.push({ type, content } as UIBlock);
          }
          if (stopped) {
            blocks.push({ type: 'text', content: '_Execution stopped._' });
          } else {
            blocks.push({ type: 'text', content: `Error: ${errText}` });
          }
          return { ...m, isStreaming: false, blocks };
        });
        // Save the partial turn so the conversation survives a server restart or page reload.
        // history = newHistory (includes user message but not the incomplete assistant reply).
        // uiMessages = next (includes partial tool blocks + error notice).
        if (sendWorkspacePath && !stopped) {
          void saveConversation(sendWorkspacePath, {
            id: sendConversationId,
            timestamp: Date.now(),
            history: newHistory,
            uiMessages: normalizeForSave(next),
            ...(summaryRef.current ? { summary: summaryRef.current } : {}),
          }).then(() => {
            if (sendGeneration === sessionGenerationRef.current) setConversationSaveRevision(r => r + 1);
          }).catch(() => { /* best effort */ });
        }
        return next;
      });
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
      if (sendGeneration === sessionGenerationRef.current) {
        if (!completed || failed || controller.signal.aborted) pauseQueue();
        setIsLoading(false);
      }
    }
  }, [history, isLoading, model, provider, pauseQueue]);

  const enqueueMessage = (...args: Parameters<typeof sendMessage>) => {
    if (!args[0].trim() && !args[7]?.length) return;
    const item = { id: uid(), generation: sessionGenerationRef.current, args };
    setQueue(q => ({ ...q, items: [...q.items, item] }));
  };
  const removeQueuedMessage = (id: string) => setQueue(q => {
    const items = q.items.filter(item => item.id !== id);
    return { items, paused: items.length > 0 && q.paused };
  });
  const resumeQueue = () => setQueue(q => ({ ...q, paused: false }));

  // Wait for the render containing the completed turn's history before dispatch.
  useEffect(() => {
    const next = queue.items[0];
    if (!next || queue.paused || suspendQueue || isLoading) return;
    if (abortControllerRef.current && !abortControllerRef.current.signal.aborted) return;
    if (next.generation !== sessionGenerationRef.current) return;
    removeQueuedMessage(next.id);
    void sendMessage(...next.args);
  }, [queue, suspendQueue, isLoading, sendMessage]);

  const clearMessages = useCallback(() => {
    setQueue({ items: [], paused: false });
    sessionGenerationRef.current += 1;
    armedReplyRef.current = null;
    abortControllerRef.current?.abort();
    watchControllerRef.current?.abort();
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    pendingSaveRef.current = null;
    failedSaveRef.current = null;
    setConversationPersistenceError(null);
    setCanRetryConversationSave(false);
    setIsLoading(false);
    setIsWatching(false);
    conversationIdRef.current = uid(); // fresh ID for the next conversation
    setActiveConversationId(conversationIdRef.current);
    setLiveSubagents({});
    setSubagentUpdatedAt({});
    // Drop the previous conversation's label so it isn't stamped onto the new one.
    hasSummaryRef.current = false;
    hasIconRef.current = false;
    summaryRef.current = undefined;
    iconRef.current = undefined;
    setUiMessages([]);
    setHistory([]);
  }, []);

  /** Restore a saved conversation into the chat (replaces current state). */
  const loadConversation = useCallback((record: ConversationRecord) => {
    setQueue({ items: [], paused: false });
    sessionGenerationRef.current += 1;
    armedReplyRef.current = null;
    abortControllerRef.current?.abort();
    watchControllerRef.current?.abort();
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    pendingSaveRef.current = null;
    failedSaveRef.current = null;
    setConversationPersistenceError(null);
    setCanRetryConversationSave(false);
    setIsLoading(false);
    setIsWatching(false);
    conversationIdRef.current = record.id;
    setActiveConversationId(record.id);
    setLiveSubagents({});
    setSubagentUpdatedAt({});
    hasSummaryRef.current = !!record.summary;
    hasIconRef.current = !!record.icon;
    summaryRef.current = record.summary;
    iconRef.current = record.icon;
    setUiMessages(record.uiMessages);
    setHistory(record.history);
  }, []);

  const retryConversationSave = useCallback(() => {
    const failed = failedSaveRef.current;
    if (!failed || failed.generation !== sessionGenerationRef.current) return;
    setCanRetryConversationSave(false);
    pendingSaveRef.current = failed;
    setConversationSaveRevision(revision => revision + 1);
  }, []);

  /** Delete all saved conversations for the current workspace. */
  const clearAllConversations = useCallback(async () => {
    const ws = workspacePathRef.current;
    if (!ws) return;
    try {
      await clearConversations(ws);
      setConversationPersistenceError(null);
    } catch (error) {
      setConversationPersistenceError(error instanceof Error ? error.message : 'Failed to clear conversations');
      throw error;
    }
  }, []);

  /** Merges a subagent record that arrived outside a turn (background subagent events). */
  const applySubagentUpdate = useCallback((record: ConversationRecord) => {
    setLiveSubagents(prev => ({ ...prev, [record.id]: record }));
    setSubagentUpdatedAt(prev => ({ ...prev, [record.id]: Date.now() }));
  }, []);

  const enqueueEventContext = useCallback((event: EventContext) => {
    eventContextQueueRef.current.enqueue(event);
  }, []);

  return {
    uiMessages,
    history,
    activeConversationId,
    activeSummary: summaryRef.current,
    activeIcon: iconRef.current,
    liveSubagents,
    subagentUpdatedAt,
    applySubagentUpdate,
    isLoading,
    isWatching,
    conversationPersistenceError,
    canRetryConversationSave,
    conversationSaveRevision,
    sendMessage,
    queue, enqueueMessage, removeQueuedMessage, resumeQueue,
    enqueueEventContext,
    stopExecution,
    clearMessages,
    sendApproval,
    sendWebApproval,
    injectProactiveMessage,
    showPendingProactive,
    markAcknowledged,
    notifyEditorActivity,
    loadConversation,
    retryConversationSave,
    clearAllConversations,
  };
}
