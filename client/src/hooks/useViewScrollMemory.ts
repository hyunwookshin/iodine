import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Remembers a scroll container's position per view when several views share it (the parent
 * chat and each subagent's conversation). Switching back to a view restores where it was left;
 * a view seen for the first time starts at the bottom when `startAtBottom` is set.
 * Returns the `onScroll` handler for the container.
 */
export function useViewScrollMemory(
  ref: RefObject<Pick<HTMLElement, 'scrollTop' | 'scrollHeight'> | null>,
  viewKey: string,
  { enabled = true, startAtBottom = false }: { enabled?: boolean; startAtBottom?: boolean } = {},
): () => void {
  const positionsRef = useRef(new Map<string, number>());
  const viewKeyRef = useRef(viewKey);

  useLayoutEffect(() => {
    viewKeyRef.current = viewKey;
    const el = ref.current;
    if (!el || !enabled) return;
    const saved = positionsRef.current.get(viewKey);
    if (saved !== undefined) el.scrollTop = saved;
    else if (startAtBottom) el.scrollTop = el.scrollHeight;
  }, [ref, viewKey, enabled, startAtBottom]);

  return useCallback(() => {
    const el = ref.current;
    if (el) positionsRef.current.set(viewKeyRef.current, el.scrollTop);
  }, [ref]);
}
