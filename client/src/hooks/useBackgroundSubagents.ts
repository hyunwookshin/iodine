import { useEffect, useRef } from 'react';
import type { ConversationRecord } from '../api/conversations';

/**
 * Subagents started with `wait: false` keep running after the parent agent's turn ends. This
 * hook listens to the active conversation's subagent events between turns: live record updates,
 * plan updates, and a "Subagent finished" message that should wake the parent. The server keeps
 * notices for conversations nobody is listening to and sends them when this stream connects.
 */

const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';

export function useBackgroundSubagents({
  conversationId,
  workspacePath,
  enabled = true,
  onUpdate,
  onFinished,
}: {
  conversationId: string;
  workspacePath: string | null;
  /** While false (e.g. during a live meeting), notices wait on the server. */
  enabled?: boolean;
  onUpdate: (record: ConversationRecord) => void;
  /** Receives the message to send the parent agent. */
  onFinished: (message: string) => void;
}) {
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  useEffect(() => {
    if (!enabled || !workspacePath || !conversationId || typeof EventSource === 'undefined') return;
    const source = new EventSource(`${API_BASE}/api/agent/subagents/events?conversationId=${encodeURIComponent(conversationId)}`);
    const parse = (event: Event): Record<string, unknown> | null => {
      try { return JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>; } catch { return null; }
    };
    source.addEventListener('subagent_update', event => {
      const record = parse(event);
      if (record && typeof record.id === 'string') onUpdateRef.current(record as unknown as ConversationRecord);
    });
    source.addEventListener('plan_updated', event => {
      const plan = parse(event);
      if (plan) window.dispatchEvent(new CustomEvent('iodine:plan', { detail: plan }));
    });
    source.addEventListener('subagent_finished', event => {
      const data = parse(event);
      if (data && typeof data.message === 'string') onFinishedRef.current(data.message);
    });
    return () => source.close();
  }, [enabled, conversationId, workspacePath]);
}

/** Stops a conversation's running subagents without waking the parent. Returns how many stopped. */
export async function stopBackgroundSubagents(conversationId: string): Promise<number> {
  const response = await fetch(`${API_BASE}/api/agent/subagents/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as { stopped?: number };
  return body.stopped ?? 0;
}
