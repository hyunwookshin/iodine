import { useState, useEffect, useCallback } from 'react';
import { fetchFileTree } from '../api/files';
import type { FileNode } from '../types';

export function useFileTree(workspacePath: string | null) {
  const [tree, setTree] = useState<FileNode | null>(null);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadTree = useCallback(async (_wsPath: string) => {
    setLoading(true);
    setError(null);
    try {
      const result = await fetchFileTree();
      setTree(result);
      // Preserve the user's expanded folders on refresh; only choose defaults on the initial load.
      setExpandedPaths(previous => {
        if (previous.size > 0) return previous;
        const expanded = new Set<string>();
        expanded.add(result.path);
        result.children
          ?.filter(node => node.type === 'directory')
          .slice(0, 5)
          .forEach(node => expanded.add(node.path));
        return expanded;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load file tree');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!workspacePath) {
      setTree(null);
      setExpandedPaths(new Set());
      return;
    }
    loadTree(workspacePath);
  }, [workspacePath, loadTree]);

  const toggleExpand = useCallback((nodePath: string, forceExpand?: boolean) => {
    setExpandedPaths(prev => {
      const next = new Set(prev);
      if (forceExpand) {
        next.add(nodePath);
      } else if (next.has(nodePath)) {
        next.delete(nodePath);
      } else {
        next.add(nodePath);
      }
      return next;
    });
  }, []);

  const refetch = useCallback(() => {
    if (workspacePath) loadTree(workspacePath);
  }, [workspacePath, loadTree]);

  return { tree, expandedPaths, toggleExpand, loading, error, refetch };
}
