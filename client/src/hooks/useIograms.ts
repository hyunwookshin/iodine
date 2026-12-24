import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createIogram,
  deleteIogram,
  fetchIogram,
  fetchIogramGitSource,
  selectIograms,
  updateIogram,
  type IogramContextInput,
  type IogramGitSource,
  type IogramSelection,
  type IogramSummary,
  type SystemGraph,
} from '../api/files';
import { fetchConversations } from '../api/conversations';
import { extractAgentContextFiles } from '../utils/contextFiles';

/**
 * A workspace can have several iograms. This hook shows the one that best matches the files the
 * user has open (the server ranks them). With no open file, or none that an iogram covers, it
 * shows the menu instead, with the server's suggestion from agent-touched files or recent commits.
 * Picking from the menu sticks until the open files change.
 */

export interface IogramOpenFile {
  path: string;
  active?: boolean;
  dirty?: boolean;
}

const EMPTY: SystemGraph = { nodes: [], edges: [] };
const CONTEXT_DEBOUNCE_MS = 300;

export function useIograms(
  workspacePath: string | null,
  openFiles: readonly IogramOpenFile[],
  /** While true (unsaved edits or a generation in progress), the shown iogram doesn't change by itself. */
  paused = false,
) {
  const [iograms, setIograms] = useState<IogramSummary[]>([]);
  const [selection, setSelection] = useState<Pick<IogramSelection, 'context' | 'suggestion'>>({ context: { tier: null, fileCount: 0 }, suggestion: null });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** Null hides the menu's Git button (not a repository, no history, or nothing usable). */
  const [gitSource, setGitSource] = useState<IogramGitSource | null>(null);
  const [graph, setGraph] = useState<SystemGraph>(EMPTY);
  /** Changes whenever a different graph is loaded, so the editor re-initializes. */
  const [graphKey, setGraphKey] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const contextKey = JSON.stringify(openFiles.map(f => [f.path, !!f.active, !!f.dirty]));
  const openFilesRef = useRef(openFiles);
  openFilesRef.current = openFiles;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  /** The context in which the user picked from the menu; auto-selection resumes when it changes. */
  const manualContextRef = useRef<string | null>(null);
  const requestRef = useRef(0);

  /** Open tabs, or agent-touched files when none are open (the server adds recent commits last). */
  const contextInput = useCallback(async (): Promise<IogramContextInput> => {
    const open = openFilesRef.current.map(f => ({ path: f.path, active: f.active, dirty: f.dirty }));
    if (open.length || !workspacePath) return { openFiles: open };
    try {
      const agentFiles = extractAgentContextFiles(await fetchConversations(workspacePath), workspacePath).map(f => f.relPath);
      return { openFiles: [], agentFiles };
    } catch {
      return { openFiles: [] };
    }
  }, [workspacePath]);

  const show = useCallback(async (id: string | null) => {
    // Set the ref now: the fetch below can resolve before the next render updates it.
    selectedIdRef.current = id;
    setSelectedId(id);
    if (!id) {
      setGraph(EMPTY);
      setGraphKey(k => k + 1);
      return;
    }
    try {
      const record = await fetchIogram(id);
      if (selectedIdRef.current !== id) return;
      setGraph(record.graph);
    } catch {
      setSelectedId(null);
      setGraph(EMPTY);
    }
    setGraphKey(k => k + 1);
  }, []);

  /** Reloads the list and, unless paused or the user picked one for this context, shows the best match. */
  const refresh = useCallback(async () => {
    const id = ++requestRef.current;
    if (!workspacePath) {
      setGitSource(null);
      setIograms([]);
      setSelection({ context: { tier: null, fileCount: 0 }, suggestion: null });
      await show(null);
      setLoaded(true);
      return;
    }
    void fetchIogramGitSource()
      .then(git => { if (id === requestRef.current) setGitSource(git.source); })
      .catch(() => { if (id === requestRef.current) setGitSource(null); });
    try {
      const result = await selectIograms(await contextInput());
      if (id !== requestRef.current) return;
      setIograms(result.iograms);
      setSelection({ context: result.context, suggestion: result.suggestion });
      const stillExists = (sid: string | null) => !!sid && result.iograms.some(i => i.id === sid);
      if (manualContextRef.current === contextKey || pausedRef.current) {
        if (selectedIdRef.current && !stillExists(selectedIdRef.current)) await show(null);
      } else {
        manualContextRef.current = null;
        const match = result.context.tier === 'open' && result.suggestion?.covers ? result.suggestion.id : null;
        if (match !== selectedIdRef.current) await show(match);
      }
    } catch {
      // Keep what is shown; the next context change retries.
    } finally {
      if (id === requestRef.current) setLoaded(true);
    }
    // contextKey is read for the manual check; refresh is re-created when it changes.
  }, [workspacePath, contextKey, contextInput, show]);

  useEffect(() => { setLoaded(false); }, [workspacePath]);
  useEffect(() => {
    const timer = setTimeout(() => { void refresh(); }, CONTEXT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [refresh]);

  /** Shows an iogram the user picked; it stays until the open files change. */
  const select = useCallback(async (id: string) => {
    manualContextRef.current = contextKey;
    await show(id);
  }, [contextKey, show]);

  /** Rechecks the workspace's Git source without disturbing the current selection or list. */
  const refreshGitSource = useCallback(() => {
    if (!workspacePath) {
      setGitSource(null);
      return;
    }
    const id = requestRef.current;
    void fetchIogramGitSource()
      .then(git => { if (id === requestRef.current) setGitSource(git.source); })
      .catch(() => { if (id === requestRef.current) setGitSource(null); });
  }, [workspacePath]);

  /** Opens the menu; it stays until the open files change. Rechecks Git, which changes as files are saved. */
  const showMenu = useCallback(() => {
    manualContextRef.current = contextKey;
    void show(null);
    void refresh();
  }, [contextKey, show, refresh]);

  const withSaving = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setSaving(true);
    setSaveError(null);
    try {
      return await fn();
    } catch (e) {
      setSaveError((e as Error).message);
      return undefined;
    } finally {
      setSaving(false);
    }
  }, []);

  /** Adds a new iogram (e.g. a generated one) and shows it. */
  const create = useCallback(async (next: SystemGraph, title?: string) => {
    const record = await withSaving(() => createIogram(next, title));
    if (!record) return;
    manualContextRef.current = contextKey;
    selectedIdRef.current = record.id;
    setSelectedId(record.id);
    setGraph(record.graph);
    setGraphKey(k => k + 1);
    void refresh();
  }, [withSaving, contextKey, refresh]);

  /** Saves edits to the shown iogram, or creates one when the menu is showing. */
  const save = useCallback(async (next: SystemGraph) => {
    const id = selectedIdRef.current;
    if (!id) return create(next);
    const record = await withSaving(() => updateIogram(id, next));
    if (record) {
      setGraph(record.graph);
      void refresh();
    }
  }, [create, withSaving, refresh]);

  const remove = useCallback(async (id: string) => {
    await withSaving(() => deleteIogram(id));
    if (selectedIdRef.current === id) await show(null);
    void refresh();
  }, [withSaving, show, refresh]);

  return {
    iograms,
    selectedId,
    selected: iograms.find(i => i.id === selectedId) ?? null,
    contextTier: selection.context.tier,
    suggestion: selection.suggestion,
    gitSource,
    graph,
    setGraph,
    graphKey,
    loaded,
    saving,
    saveError,
    contextInput,
    refreshGitSource,
    select,
    showMenu,
    create,
    save,
    remove,
  };
}
