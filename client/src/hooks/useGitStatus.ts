import { useState } from 'react';
import { usePolling } from './usePolling';
import { fetchGitStatus, type GitFileStatus } from '../api/files';

export type { GitFileStatus };

export function useGitStatus(workspacePath: string | null): Record<string, GitFileStatus> {
  const [gitStatus, setGitStatus] = useState<Record<string, GitFileStatus>>({});

  usePolling(async isCurrent => {
    if (!workspacePath) {
      if (isCurrent()) setGitStatus({});
      return;
    }
    try {
      const status = await fetchGitStatus();
      if (isCurrent()) setGitStatus(status);
    } catch {
      if (isCurrent()) setGitStatus({});
    }
  }, true, 3000, workspacePath);

  return gitStatus;
}
