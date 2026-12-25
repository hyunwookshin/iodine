import { useCallback, useEffect, useRef } from 'react';

export type PollTask = (isCurrent: () => boolean) => Promise<void>;

/**
 * Run a task immediately, then on an interval and when the window regains focus.
 * A task is never started twice in the same polling lifecycle. The `isCurrent`
 * predicate becomes false when that lifecycle is cleaned up, so async results
 * from an old workspace/file can be discarded instead of updating current state.
 */
export function usePolling(
  task: PollTask,
  enabled = true,
  intervalMs = 3000,
  resetKey?: unknown,
): () => Promise<void> {
  const taskRef = useRef(task);
  taskRef.current = task;
  const runRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    let active = true;
    let inFlight: Promise<void> | null = null;
    let followUp: Promise<void> | null = null;
    let runAgain = false;

    const run = (): Promise<void> => {
      if (!active || !enabled) return Promise.resolve();
      if (followUp) return followUp;
      if (inFlight) {
        runAgain = true;
        followUp = inFlight.catch(() => {}).then(async () => {
          followUp = null;
          if (!active || !runAgain) return;
          runAgain = false;
          await run();
        });
        return followUp;
      }

      const current = () => active;
      const request = Promise.resolve().then(() => active ? taskRef.current(current) : undefined);
      const wrappedRequest = request.finally(() => {
        if (inFlight === wrappedRequest) inFlight = null;
      });
      inFlight = wrappedRequest;
      return wrappedRequest;
    };

    runRef.current = run;
    if (enabled) {
      void run();
      const interval = window.setInterval(() => { void run(); }, intervalMs);
      window.addEventListener('focus', run);

      return () => {
        active = false;
        window.clearInterval(interval);
        window.removeEventListener('focus', run);
        if (runRef.current === run) runRef.current = null;
      };
    }

    return () => {
      active = false;
      if (runRef.current === run) runRef.current = null;
    };
  }, [enabled, intervalMs, resetKey]);

  return useCallback(() => runRef.current?.() ?? Promise.resolve(), []);
}
