import { useEffect, useState } from 'react';

/** A subagent with no update for this long shows "…" instead of a spinner. */
export const SUBAGENT_STALE_MS = 30_000;

/** True once `lastUpdateAt` is SUBAGENT_STALE_MS old; re-renders when that moment passes. Null is never stale. */
export function useStale(lastUpdateAt: number | null): boolean {
  const [stale, setStale] = useState(() => lastUpdateAt !== null && Date.now() - lastUpdateAt >= SUBAGENT_STALE_MS);
  useEffect(() => {
    if (lastUpdateAt === null) { setStale(false); return; }
    const left = lastUpdateAt + SUBAGENT_STALE_MS - Date.now();
    setStale(left <= 0);
    if (left <= 0) return;
    const timer = setTimeout(() => setStale(true), left);
    return () => clearTimeout(timer);
  }, [lastUpdateAt]);
  return stale;
}

/** Content of a running subagent's status dot: a spinner while updates arrive, "…" once quiet for 30 s. */
export function SubagentActivity({ lastUpdateAt }: { lastUpdateAt: number }) {
  const stale = useStale(lastUpdateAt);
  return stale ? (
    <span data-testid="subagent-activity" data-state="stale" title="No update in the last 30 seconds">…</span>
  ) : (
    <span
      data-testid="subagent-activity"
      data-state="active"
      title="Working"
      aria-label="Working"
      style={{ width: 8, height: 8, boxSizing: 'border-box', border: '1.5px solid currentColor', borderTopColor: 'transparent', borderRadius: '50%', animation: 'subagent-spin 0.8s linear infinite' }}
    />
  );
}
