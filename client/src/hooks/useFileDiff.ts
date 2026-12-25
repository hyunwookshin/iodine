import { useState, useEffect, useCallback, useRef } from 'react';
import { usePolling } from './usePolling';
import { fetchFileDiffWithContent, type DiffData } from '../api/files';

export type { DiffData };

export function useFileDiff(
  filePath: string | null,
  content: string,
): { diff: DiffData | null; refreshDiff: () => void } {
  const [diff, setDiff] = useState<DiffData | null>(null);
  const filePathRef = useRef(filePath);
  const contentRef = useRef(content);
  filePathRef.current = filePath;
  contentRef.current = content;

  const fetchDiff = useCallback(async (): Promise<DiffData | null> => {
    const path = filePathRef.current;
    if (!path) return null;
    return fetchFileDiffWithContent(path, contentRef.current);
  }, []);

  const pollDiff = useCallback(async (isCurrent: () => boolean) => {
    if (!filePathRef.current) {
      if (isCurrent()) setDiff(null);
      return;
    }
    try {
      const data = await fetchDiff();
      if (isCurrent()) setDiff(data);
    } catch {
      if (isCurrent()) setDiff(null);
    }
  }, [fetchDiff]);

  const runPoll = usePolling(pollDiff, !!filePath, 3000, filePath);

  /** Force an immediate content-based refresh (used after in-editor reverts). */
  const refreshDiff = useCallback(() => {
    void runPoll();
  }, [runPoll]);

  useEffect(() => {
    if (!filePath) setDiff(null);
  }, [filePath]);

  return { diff, refreshDiff };
}
