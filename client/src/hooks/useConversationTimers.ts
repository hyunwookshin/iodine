import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Wake-up timers set by the agent's `set_timer` tool. The server announces a timer with a
 * `timer_set` event (re-dispatched as the `iodine:timer-set` window event); this hook stores it,
 * counts down, and calls `onFire` when it is due — but only while its conversation is the active
 * one, so a timer never fires into the wrong chat. Timers survive reloads via localStorage.
 */

export interface ConversationTimer {
  id: string;
  conversationId: string;
  workspacePath: string | null;
  seconds: number;
  note: string;
  /** Epoch milliseconds. */
  firesAt: number;
}

export const TIMER_SET_EVENT = 'iodine:timer-set';
export const TIMERS_STORAGE_KEY = 'iodine-timers';
/** Timers whose conversation is never reopened are dropped this long after they were due. */
const STALE_TIMER_MS = 7 * 24 * 60 * 60 * 1000;

export interface TimerSetDetail {
  id: string;
  seconds: number;
  note: string;
  conversationId: string;
  workspacePath: string | null;
}

function isTimer(value: unknown): value is ConversationTimer {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === 'string' && typeof v.conversationId === 'string'
    && (typeof v.workspacePath === 'string' || v.workspacePath === null)
    && typeof v.seconds === 'number' && typeof v.note === 'string' && typeof v.firesAt === 'number';
}

function loadTimers(now: number): ConversationTimer[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(TIMERS_STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isTimer).filter(t => now - t.firesAt < STALE_TIMER_MS) : [];
  } catch {
    return [];
  }
}

function saveTimers(timers: ConversationTimer[]) {
  try {
    if (timers.length) localStorage.setItem(TIMERS_STORAGE_KEY, JSON.stringify(timers));
    else localStorage.removeItem(TIMERS_STORAGE_KEY);
  } catch {
    // Timers still work for this session when storage is unavailable.
  }
}

export function formatTimerDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`;
  const m = Math.round((s % 3600) / 60);
  return `${Math.floor(s / 3600)}h${m ? ` ${m}m` : ''}`;
}

/** Countdown text for a chip, e.g. "4:05" or "1:02:30". */
export function formatCountdown(msLeft: number): string {
  const total = Math.max(0, Math.ceil(msLeft / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function useConversationTimers({
  activeConversationId,
  workspacePath,
  paused = false,
  onFire,
}: {
  activeConversationId: string;
  workspacePath: string | null;
  /** While true (e.g. during a live meeting), due timers wait. */
  paused?: boolean;
  onFire: (timer: ConversationTimer) => void;
}) {
  const [timers, setTimers] = useState<ConversationTimer[]>(() => loadTimers(Date.now()));
  const [now, setNow] = useState(() => Date.now());
  const onFireRef = useRef(onFire);
  onFireRef.current = onFire;

  useEffect(() => saveTimers(timers), [timers]);

  useEffect(() => {
    const onSet = (event: Event) => {
      const detail = (event as CustomEvent<TimerSetDetail>).detail;
      if (!detail || typeof detail.id !== 'string' || typeof detail.seconds !== 'number') return;
      const timer: ConversationTimer = { ...detail, firesAt: Date.now() + detail.seconds * 1000 };
      setTimers(prev => [...prev.filter(t => t.id !== timer.id), timer]);
      setNow(Date.now());
    };
    window.addEventListener(TIMER_SET_EVENT, onSet);
    return () => window.removeEventListener(TIMER_SET_EVENT, onSet);
  }, []);

  const hasTimers = timers.length > 0;
  useEffect(() => {
    if (!hasTimers) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [hasTimers]);

  const isActive = useCallback(
    (t: ConversationTimer) => t.conversationId === activeConversationId && t.workspacePath === workspacePath,
    [activeConversationId, workspacePath],
  );

  useEffect(() => {
    if (paused) return;
    const due = timers.filter(t => isActive(t) && t.firesAt <= now).sort((a, b) => a.firesAt - b.firesAt);
    if (due.length === 0) return;
    const dueIds = new Set(due.map(t => t.id));
    setTimers(prev => prev.filter(t => !dueIds.has(t.id)));
    for (const t of due) onFireRef.current(t);
  }, [timers, now, paused, isActive]);

  const cancelTimer = useCallback((id: string) => {
    setTimers(prev => prev.filter(t => t.id !== id));
  }, []);

  const activeTimers = timers.filter(isActive).sort((a, b) => a.firesAt - b.firesAt);
  return { timers: activeTimers, now, cancelTimer };
}
