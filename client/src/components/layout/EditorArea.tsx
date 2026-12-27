import React, { forwardRef, useImperativeHandle, useState, useEffect, useCallback, useRef } from 'react';
import type { editor as MonacoEditorAPI } from 'monaco-editor';
import { MarkdownRenderer } from '../editor/MarkdownRenderer';
import { PlanView } from '../editor/PlanView';
import { useSummary } from '../../hooks/useSummary';
import { resolveWorkspacePath } from '../editor/MarkdownUtils';
import { EditorTabs } from '../editor/EditorTabs';
import { MonacoEditor } from '../editor/MonacoEditor';
import { WelcomeScreen } from '../editor/WelcomeScreen';
import { ImageViewer } from '../editor/ImageViewer';
import { PdfViewer } from '../editor/PdfViewer';
import MergeConflictView from '../editor/MergeConflictView';
import { CommitDiffView } from '../editor/CommitDiffView';
import { ChangesView, type ChangesFocus, type ChangesViewHandle } from '../editor/ChangesView';
import { fetchWorkingDiff, type WorkingDiff } from '../../api/files';
import { usePolling } from '../../hooks/usePolling';
import { LiveMeetingCard } from '../editor/LiveMeetingCard';
import { FilePathLink } from '../editor/FilePathLink';
import { SettingsPage } from '../settings/SettingsPage';
import { useSetting, type SettingsSectionId } from '../../settings';
import { FileCheck2 } from 'lucide-react';
import { useFileDiff } from '../../hooks/useFileDiff';
import { hasConflictMarkers } from '../../utils/mergeConflict';
import { looksLikePath } from '../../utils/filePath';
import type { OpenFile } from '../../types';
import type { Provider } from '../../providers';

const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';

type EditorView = 'source' | 'preview' | 'summary' | 'conflicts';

interface EditorAreaProps {
  openFiles: OpenFile[];
  activeFilePath: string | null;
  onTabClick: (path: string) => void;
  onTabClose: (path: string) => void;
  onTabReorder?: (fromIndex: number, toIndex: number) => void;
  onContentChange: (path: string, content: string) => void;
  workspacePath: string | null;
  provider: Provider;
  model: string;
  /** When set to the active file's path, the editor switches to the AI summary view. */
  summaryRequestPath?: string | null;
  /** Called once the summary request has been consumed. */
  onSummaryHandled?: () => void;
  /** Fired on editor scroll — forwarded to MonacoEditor for activity tracking. */
  onActivity?: () => void;
  /** Called whenever the editor view switches between source / preview / summary. */
  onEditorViewChange?: (view: string) => void;
  /** Called whenever the AI summary text changes (streaming or cached load), so the
   *  parent can feed it to the outline panel without duplicating summary state. */
  onSummaryContentChange?: (content: string) => void;
  /** Called as the user scrolls preview/summary, reporting the heading currently at the top. */
  onActiveHeadingChange?: (id: string | null) => void;
  /** Called when a relative markdown link points to a file not yet open — should open it as a tab. */
  onOpenFile?: (path: string) => void;
  /** Called when a markdown link navigates to another .md file — parent should set previewRequestPath. */
  onPreviewRequest?: (path: string) => void;
  /** Called when a wiki-link target has a cached AI summary — parent should set summaryRequestPath. */
  onSummaryRequest?: (path: string) => void;
  /** When set to a file path, switches that file to preview once it becomes active. */
  previewRequestPath?: string | null;
  /** Called once the preview request has been consumed. */
  onPreviewHandled?: () => void;
  /** Called whenever the user opens the AI summary view (generate or view cached). */
  onSummaryOpen?: () => void;
  /** Whether the navigation stack has a previous entry to go back to. */
  canGoBack?: boolean;
  /** Whether the navigation stack has a forward entry. */
  canGoForward?: boolean;
  /** Navigate back in the file history stack. */
  onGoBack?: () => void;
  /** Navigate forward in the file history stack. */
  onGoForward?: () => void;
  /** When set, show the commit diff overlay for this hash. */
  activeCommitHash?: string | null;
  /** Called when the commit diff overlay is closed. */
  onCommitDiffClose?: () => void;
  /** Called when the user clicks "Checkout" in the commit diff overlay. */
  onCommitCheckout?: (hash: string) => void;
  /** Called when the user clicks "+ Ask Assistant" in the commit diff overlay. */
  onCommitDiffAddToContext?: (shortHash: string, content: string) => void;
  /** When true, renders the floating live meeting card over the editor. */
  activeMeeting?: boolean;
  /** Called when the user closes the live meeting card. */
  onMeetingClose?: () => void;
  /** Live AnalyserNode from the meeting hook for waveform visualisation. */
  meetingAnalyserNode?: AnalyserNode | null;
  /** Live AnalyserNode on the mic input path — drives the bottom glow bar. */
  meetingMicAnalyserNode?: AnalyserNode | null;
  /** Who is currently speaking in the meeting. */
  meetingSpeaking?: 'user' | 'agent' | 'idle';
  /** Controlled mute state for the meeting card. */
  meetingMuted?: boolean;
  /** Called when the user clicks the mute button in the meeting card. */
  onMeetingMuteToggle?: () => void;
  /** When true, editor is joined seamlessly to the right panel. */
  joinedRight?: boolean;
  /** Run a shell command in Iodine's integrated terminal (used by Settings setup flows). */
  onRunInTerminal?: (cmd: string) => void;
  /** Open the Settings tab, optionally focusing a specific section (e.g. 'editor'). */
  onOpenSettings?: (section?: SettingsSectionId) => void;
  /** Section focus request forwarded to SettingsPage when Settings is opened programmatically. */
  settingsSectionRequest?: { section: SettingsSectionId; key: number } | null;
  /** Called when the user steps through modified files with ← / → in Diff Mode. */
  onDiffNavigate?: (absPath: string) => void;
}

export interface EditorAreaHandle {
  getVisibleContext: () => string | null;
  navigateToLine: (filePath: string, line: number, endLine?: number, startCol?: number, endCol?: number) => void;
  scrollToHeading: (id: string) => void;
}

function isPreviewable(path: string) {
  return path.endsWith('.md') || path.endsWith('.html');
}

/* Markdown path and heading helpers live in editor/MarkdownUtils.ts. */

const btnStyle: React.CSSProperties = {
  padding: '2px 10px',
  height: 20,
  fontSize: 11,
  fontWeight: 600,
  letterSpacing: '0.02em',
  border: 'none',
  borderRadius: 'var(--radius-pill)',
  cursor: 'pointer',
  userSelect: 'none',
  whiteSpace: 'nowrap',
  display: 'inline-flex',
  alignItems: 'center',
};

export const EditorArea = forwardRef<EditorAreaHandle, EditorAreaProps>(
  function EditorArea({ openFiles, activeFilePath, onTabClick, onTabClose, onTabReorder, onContentChange, workspacePath, provider, model, summaryRequestPath, onSummaryHandled, onActivity, onEditorViewChange, onSummaryContentChange, onActiveHeadingChange, onOpenFile, onPreviewRequest, previewRequestPath, onPreviewHandled, onSummaryRequest, onSummaryOpen, canGoBack, canGoForward, onGoBack, onGoForward, activeCommitHash, onCommitDiffClose, onCommitCheckout, onCommitDiffAddToContext, activeMeeting, onMeetingClose, meetingAnalyserNode, meetingMicAnalyserNode, meetingSpeaking, meetingMuted, onMeetingMuteToggle, joinedRight, onRunInTerminal, onOpenSettings, settingsSectionRequest, onDiffNavigate }, ref) {
    const activeFile = openFiles.find(f => f.path === activeFilePath) ?? null;
    const { diff: diffData, refreshDiff } = useFileDiff(
      (activeFile?.isImage || activeFile?.isUrl || activeFile?.isExternal || activeFile?.isSettings || activeFile?.plan) ? null : (activeFile?.path ?? null),
      activeFile?.content ?? '',
    );
    const containerRef = useRef<HTMLDivElement>(null);
    const monacoEditorRef = useRef<MonacoEditorAPI.IStandaloneCodeEditor | null>(null);
    const scrollPercentageRef = useRef(0);
    const previousViewRef = useRef<EditorView>('source');
    const previewRef = useRef<HTMLDivElement | null>(null);
    const summaryRef = useRef<HTMLDivElement | null>(null);
    // Suppresses scroll-based heading tracking briefly after a programmatic scrollToHeading
    // so the outline doesn't jerk through intermediate positions during smooth scroll.
    const suppressTrackingUntilRef = useRef(0);
    // Vim mode: the global `editor.vimMode` setting is the default; a per-tab
    // override (keyed by file path, in-memory) wins when present.
    const [globalVim] = useSetting('editor.vimMode');
    const [vimByPath, setVimByPath] = useState<Record<string, boolean>>({});
    const vimEnabled = !!activeFile && (vimByPath[activeFile.path] ?? globalVim);

    const [editorView, setEditorView] = useState<EditorView>('source');

    // Diff Mode: workspace files with uncommitted changes show in one scrollable Changes view
    // (hunks only, against git HEAD); files without changes open in the editor as usual.
    const [viewMode] = useSetting('editor.viewMode');
    const diffModeOn = viewMode === 'diff' && !!workspacePath;
    const [workingChanges, setWorkingChanges] = useState<WorkingDiff | null>(null);
    usePolling(async isCurrent => {
      try {
        const diff = await fetchWorkingDiff();
        if (isCurrent()) setWorkingChanges(diff);
      } catch {
        if (isCurrent()) setWorkingChanges(null);
      }
    }, diffModeOn, 4000, workspacePath);
    useEffect(() => { if (!diffModeOn) setWorkingChanges(null); }, [diffModeOn]);
    const workspaceRelative = (abs: string) => (workspacePath && abs.startsWith(`${workspacePath}/`) ? abs.slice(workspacePath.length + 1) : null);
    const activeRel = activeFile && !activeFile.isExternal && !activeFile.isImage && !activeFile.isPdf && !activeFile.isUrl
      && !activeFile.isDirectory && !activeFile.isSettings && !activeFile.plan ? workspaceRelative(activeFile.path) : null;
    const changedFiles = workingChanges?.repo ? workingChanges.files : [];
    const hasChanges = (rel: string | null) => !!rel && changedFiles.some(f => f.path === rel);
    const activeHasChanges = hasChanges(activeRel);
    // Files opened from the Changes view to edit stay in File Mode until "Back to changes".
    const [editingFromChanges, setEditingFromChanges] = useState<ReadonlySet<string>>(new Set());
    // The Changes view on request (toolbar) while an unchanged file is active.
    const [showChangesAnyway, setShowChangesAnyway] = useState(false);
    // In Diff Mode, unchanged files show a notice first until the user clicks "Continue".
    const [showUnchangedFile, setShowUnchangedFile] = useState(false);
    useEffect(() => {
      setShowChangesAnyway(false);
      setShowUnchangedFile(false);
    }, [activeFilePath]);
    const [changesFocus, setChangesFocus] = useState<ChangesFocus | null>(null);
    const changesViewRef = useRef<ChangesViewHandle>(null);
    const showChangesView = diffModeOn && !!workingChanges?.repo && editorView === 'source' && !activeCommitHash && !!activeRel
      && ((activeHasChanges && !editingFromChanges.has(activeFile!.path)) || showChangesAnyway);
    const showUnchangedNotice = diffModeOn && !!workingChanges?.repo && editorView === 'source' && !activeCommitHash && !!activeRel
      && !activeHasChanges && !showChangesView && !showUnchangedFile;
    // Track the focused modified file when stepping onto a modified file that can't change the active tab (e.g. deleted).
    const [focusedChangedPath, setFocusedChangedPath] = useState<string | null>(null);
    useEffect(() => { setFocusedChangedPath(null); }, [activeRel]);
    useEffect(() => { if (!showChangesView) setFocusedChangedPath(null); }, [showChangesView]);
    // Bring the active file's section into view when it becomes active.
    useEffect(() => {
      if (showChangesView && activeRel && activeHasChanges) setChangesFocus(f => ({ path: activeRel, key: (f?.key ?? 0) + 1 }));
    }, [activeRel, showChangesView]); // eslint-disable-line react-hooks/exhaustive-deps
    // Read by the imperative handle (open_file navigation, visible context) without re-creating it.
    const diffStateRef = useRef({ diffModeOn, changedFiles, editingFromChanges, showChangesView, showUnchangedNotice });
    diffStateRef.current = { diffModeOn, changedFiles, editingFromChanges, showChangesView, showUnchangedNotice };
    const openFromChanges = (rel: string, line: number) => {
      const abs = `${workspacePath}/${rel}`;
      setEditingFromChanges(prev => new Set(prev).add(abs));
      pendingNavigationRef.current = { filePath: abs, line, endLine: line };
      if (abs !== activeFilePath) onOpenFile?.(abs);
    };

    // Pending navigation request: open a file at a line and highlight a range.
    // Stored in a ref so it can be applied when the Monaco editor mounts for the target file.
    const pendingNavigationRef = useRef<{ filePath: string; line: number; endLine: number; startCol?: number; endCol?: number } | null>(null);
    const decorationIdsRef = useRef<string[]>([]);
    // Remembers the last editor view per file path so navigating back restores it.
    const viewByPathRef = useRef<Map<string, EditorView>>(new Map());
    // Remembers the scroll position (0–1 ratio) per file path.
    const scrollByPathRef = useRef<Map<string, number>>(new Map());

    // Reset view & summary when switching files.
    // Restores the last view the user was in for this file (unless it was 'conflicts').
    // Directories always go straight to summary view.
    useEffect(() => {
      const saved = activeFile?.path ? viewByPathRef.current.get(activeFile.path) : undefined;
      const view: EditorView = (() => {
        if (activeFile?.isDirectory) return 'summary';
        if (!saved || saved === 'conflicts') return 'source';
        if (saved === 'preview' && !isPreviewable(activeFile?.path ?? '')) return 'source';
        return saved;
      })();
      setEditorView(view);
      // Restore the saved scroll position for this file (0 if first visit).
      scrollPercentageRef.current = activeFile?.path
        ? (scrollByPathRef.current.get(activeFile.path) ?? 0)
        : 0;
      previousViewRef.current = view;
      // Preview and summary have no onMount hook like Monaco's onEditorMount, so
      // restoreScrollPercentage must be called here. The double-rAF inside it waits
      // for React to render the new file content before applying scrollTop.
      // Source view is handled by onEditorMount — no call needed here.
      if (view === 'preview' || view === 'summary') {
        restoreScrollPercentage(view);
      }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeFile?.path]);

    // Persist the current view per file so navigating back restores it.
    useEffect(() => {
      if (activeFile?.path) viewByPathRef.current.set(activeFile.path, editorView);
    }, [editorView, activeFile?.path]);

    const {
      summaryContent,
      summaryLoading,
      summaryError,
      hasCachedSummary,
      cachedSummaryObsolete,
      summaryObsolete,
      handleSwitchToSummary,
      handleRegenerateSummary,
    } = useSummary({
      activeFile,
      workspacePath,
      provider,
      model,
      editorView,
      setEditorView,
      summaryRequestPath,
      onSummaryHandled,
      onSummaryOpen,
      onSummaryContentChange,
    });

    // Honor an external request to show the preview for the active file (e.g. markdown wiki navigation).
    // Runs after the file-switch reset effect so it reliably overrides 'source'.
    useEffect(() => {
      if (!previewRequestPath || !activeFile) return;
      if (activeFile.path !== previewRequestPath) return;
      if (isPreviewable(activeFile.path)) setEditorView('preview');
      onPreviewHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [previewRequestPath, activeFile?.path]);

    /** Apply a stored navigation request to the given Monaco editor instance. */
    const applyNavigation = useCallback((editor: MonacoEditorAPI.IStandaloneCodeEditor, line: number, endLine: number, startCol?: number, endCol?: number) => {
      const model = editor.getModel();
      if (!model) return;
      editor.revealLineInCenter(line);
      const hasColRange = startCol != null && endCol != null;
      decorationIdsRef.current = editor.deltaDecorations(decorationIdsRef.current, [{
        range: {
          startLineNumber: line,
          startColumn: hasColRange ? startCol : 1,
          endLineNumber: endLine,
          endColumn: hasColRange ? endCol : model.getLineMaxColumn(endLine),
        },
        options: {
          isWholeLine: !hasColRange,
          className: 'tutor-line-highlight',
          linesDecorationsClassName: 'tutor-line-gutter',
        },
      }]);
    }, []);

    /** Capture the current scroll position as a 0–1 ratio before switching views,
     *  and persist it to scrollByPathRef so navigation back restores the same spot. */
    const captureScrollPercentage = useCallback(() => {
      const editor = monacoEditorRef.current;
      if (editor && editorView === 'source') {
        const scrollable = editor.getScrollHeight() - editor.getLayoutInfo().height;
        const pct = scrollable > 0 ? editor.getScrollTop() / scrollable : 0;
        scrollPercentageRef.current = pct;
        if (activeFile?.path) scrollByPathRef.current.set(activeFile.path, pct);
        return;
      }
      const el = previewRef.current;
      if (el && editorView === 'preview') {
        const scrollable = el.scrollHeight - el.clientHeight;
        const pct = scrollable > 0 ? el.scrollTop / scrollable : 0;
        scrollPercentageRef.current = pct;
        if (activeFile?.path) scrollByPathRef.current.set(activeFile.path, pct);
      }
    }, [editorView, activeFile?.path]);

    /** Walk heading elements in the container and report which one is at the top of the viewport.
     *  Deduplicates ids the same way parseHeadings does (append -N for Nth duplicate). */
    const trackActiveHeading = useCallback((container: HTMLDivElement) => {
      if (!onActiveHeadingChange) return;
      if (Date.now() < suppressTrackingUntilRef.current) return;
      const containerTop = container.getBoundingClientRect().top;
      const threshold = containerTop + 60;
      const headings = container.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]');
      let activeId: string | null = null;
      const seen = new Map<string, number>();
      for (const h of headings) {
        const base = h.id;
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        const uniqueId = n === 0 ? base : `${base}-${n}`;
        if (h.getBoundingClientRect().top <= threshold) activeId = uniqueId;
        else break;
      }
      onActiveHeadingChange(activeId);
    }, [onActiveHeadingChange]);

    /** Restore the captured scroll position in the newly visible view. */
    const restoreScrollPercentage = useCallback((view: EditorView) => {
      const percentage = scrollPercentageRef.current;
      const restore = () => {
        if (view === 'source') {
          const editor = monacoEditorRef.current;
          if (!editor) return false;
          const scrollable = editor.getScrollHeight() - editor.getLayoutInfo().height;
          editor.setScrollTop(Math.max(0, scrollable * percentage));
          return true;
        }
        if (view === 'preview') {
          const el = previewRef.current;
          if (!el) return false;
          const scrollable = el.scrollHeight - el.clientHeight;
          el.scrollTop = Math.max(0, scrollable * percentage);
          return true;
        }
        if (view === 'summary') {
          const el = summaryRef.current;
          if (!el) return false;
          const scrollable = el.scrollHeight - el.clientHeight;
          el.scrollTop = Math.max(0, scrollable * percentage);
          return true;
        }
        return true;
      };
      // Two frames: first lets React render the new view, second waits for layout.
      requestAnimationFrame(() => { restore(); requestAnimationFrame(restore); });
    }, []);

    // Restore scroll whenever the view changes (source ↔ preview).
    useEffect(() => {
      const previous = previousViewRef.current;
      if (editorView !== previous) {
        previousViewRef.current = editorView;
        restoreScrollPercentage(editorView);
      }
    }, [editorView, restoreScrollPercentage]);

    // Notify parent when the editor view changes.
    useEffect(() => {
      onEditorViewChange?.(editorView);
    }, [editorView, onEditorViewChange]);

    useImperativeHandle(ref, () => ({
      navigateToLine: (filePath: string, line: number, endLine?: number, startCol?: number, endCol?: number) => {
        // Diff Mode: a file with changes is shown in the Changes view, so jump there instead.
        const diffState = diffStateRef.current;
        const rel = workspaceRelative(filePath);
        if (diffState.diffModeOn && rel && diffState.changedFiles.some(f => f.path === rel) && !diffState.editingFromChanges.has(filePath)) {
          pendingNavigationRef.current = null;
          setChangesFocus(f => ({ path: rel, line, key: (f?.key ?? 0) + 1 }));
          return;
        }
        if (diffState.diffModeOn && rel && !diffState.changedFiles.some(f => f.path === rel)) {
          setShowUnchangedFile(true);
        }
        const resolvedEndLine = endLine ?? line;
        pendingNavigationRef.current = { filePath, line, endLine: resolvedEndLine, startCol, endCol };
        // If the target file is already active and Monaco is mounted, apply immediately
        if (monacoEditorRef.current && activeFilePath === filePath) {
          applyNavigation(monacoEditorRef.current, line, resolvedEndLine, startCol, endCol);
          pendingNavigationRef.current = null;
        }
      },
      scrollToHeading: (id: string) => {
        const container = editorView === 'summary' ? summaryRef.current : previewRef.current;
        if (!container) return;
        suppressTrackingUntilRef.current = Date.now() + 1200;
        // Walk headings with the same dedup logic as parseHeadings to find the right element.
        const headings = container.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]');
        const seen = new Map<string, number>();
        let target: HTMLElement | null = null;
        for (const h of headings) {
          const base = h.id;
          const n = seen.get(base) ?? 0;
          seen.set(base, n + 1);
          const uniqueId = n === 0 ? base : `${base}-${n}`;
          if (uniqueId === id) { target = h; break; }
        }
        if (!target) return;
        const offset = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
        container.scrollTo({ top: offset - 16, behavior: 'smooth' });
      },
      getVisibleContext: () => {
        if (diffStateRef.current.showChangesView) return changesViewRef.current?.getVisibleContext() ?? null;
        if (diffStateRef.current.showUnchangedNotice) return null;
        const fileName = activeFile?.name ?? '';

        // When the user is viewing the generated summary, send that content
        // rather than the source hidden behind the summary view.
        if (editorView === 'summary') {
          if (!summaryContent.trim()) return null;
          return `File: ${fileName} (generated summary)\n${summaryContent}`;
        }

        const editor = monacoEditorRef.current;
        if (!editor) return null;
        const model = editor.getModel();
        if (!model) return null;

        // Prefer selected text
        const selection = editor.getSelection();
        if (selection && !selection.isEmpty()) {
          const startLine = selection.startLineNumber;
          const endLine = selection.endLineNumber;
          const lines: string[] = [];
          for (let i = startLine; i <= endLine; i++) {
            lines.push(`${i}: ${model.getLineContent(i)}`);
          }
          return `File: ${fileName} (selected lines ${startLine}-${endLine})\n${lines.join('\n')}`;
        }

        // Fall back to visible range
        const ranges = editor.getVisibleRanges();
        if (!ranges.length) return null;
        const range = ranges[0];
        const startLine = range.startLineNumber;
        const endLine = range.endLineNumber;
        const lines: string[] = [];
        for (let i = startLine; i <= endLine; i++) {
          lines.push(`${i}: ${model.getLineContent(i)}`);
        }
        return `File: ${fileName} (visible lines ${startLine}-${endLine})\n${lines.join('\n')}`;
      },
    }), [applyNavigation, activeFilePath, activeFile, editorView, summaryContent]);

    // Built-in pages (e.g. Settings) get no file toolbar buttons.
    const isFileTab = !!activeFile && !activeFile.isSettings && !activeFile.plan;
    const showPreviewButton = isFileTab && !activeFile.isImage && !activeFile.isPdf && !activeFile.isDirectory && !activeFile.isUrl && isPreviewable(activeFile.path);
    const showSummaryButton = isFileTab && !activeFile.isImage && !activeFile.isPdf && !activeFile.isDirectory && !activeFile.isUrl && (!!workspacePath || !!activeFile.isExternal) && !activeFile.path.endsWith('.md');
    const showConflictsButton = isFileTab && !activeFile.isImage && !activeFile.isPdf && !activeFile.isUrl && !activeFile.isDirectory && !activeFile.isExternal && hasConflictMarkers(activeFile.content ?? '');
    const showVimButton = isFileTab && !activeFile.isImage && !activeFile.isPdf && !activeFile.isUrl && !activeFile.isDirectory && editorView === 'source' && !activeCommitHash && !showChangesView && !showUnchangedNotice;

    // Diff Mode overloads the breadcrumb ← / → arrows to step through modified files.
    const diffNavActive = diffModeOn && !!workingChanges?.repo && isFileTab;
    const currentDiffIndex = (() => {
      if (!diffNavActive || changedFiles.length === 0) return -1;
      if (focusedChangedPath) {
        const idx = changedFiles.findIndex(f => f.path === focusedChangedPath);
        if (idx >= 0) return idx;
      }
      if (activeRel) {
        return changedFiles.findIndex(f => f.path === activeRel);
      }
      return -1;
    })();
    const stepModifiedFile = useCallback((delta: -1 | 1) => {
      if (!workspacePath || changedFiles.length === 0) return;
      const nextIdx = currentDiffIndex === -1
        ? (delta > 0 ? 0 : changedFiles.length - 1)
        : (currentDiffIndex + delta + changedFiles.length) % changedFiles.length;
      const target = changedFiles[nextIdx];
      if (!target) return;
      const abs = `${workspacePath}/${target.path}`;
      onDiffNavigate?.(abs);
      setFocusedChangedPath(target.path);
      setEditorView('source');
      setChangesFocus(f => ({ path: target.path, key: (f?.key ?? 0) + 1 }));
      if (target.status === 'deleted') {
        // Deleted files don't exist on disk; reveal them inside ChangesView.
        setShowChangesAnyway(true);
        return;
      }
      setEditingFromChanges(prev => {
        if (!prev.has(abs)) return prev;
        const next = new Set(prev);
        next.delete(abs);
        return next;
      });
      if (abs !== activeFilePath) {
        if (openFiles.some(f => f.path === abs)) onTabClick(abs);
        else onOpenFile?.(abs);
      }
    }, [workspacePath, changedFiles, currentDiffIndex, activeFilePath, openFiles, onTabClick, onOpenFile, onDiffNavigate]);

    /**
     * Mount handler for the source editor, in File Mode or Diff Mode (the diff's editable side):
     * the ref used by open_file, highlights and the visible context, scroll memory, and any
     * navigation that arrived before the editor existed.
     */
    const mountSourceEditor = (editor: MonacoEditorAPI.IStandaloneCodeEditor) => {
      const file = activeFile;
      if (!file) return;
      monacoEditorRef.current = editor;
      // Track Monaco scroll continuously so the position is saved
      // to scrollByPathRef before this editor instance unmounts.
      const filePath = file.path;
      editor.onDidScrollChange(() => {
        const scrollable = editor.getScrollHeight() - editor.getLayoutInfo().height;
        const pct = scrollable > 0 ? editor.getScrollTop() / scrollable : 0;
        scrollPercentageRef.current = pct;
        scrollByPathRef.current.set(filePath, pct);
      });
      // Apply any pending navigation for this file
      const nav = pendingNavigationRef.current;
      if (nav && nav.filePath === file.path) {
        pendingNavigationRef.current = null;
        applyNavigation(editor, nav.line, nav.endLine, nav.startCol, nav.endCol);
      }
      restoreScrollPercentage('source');
    };
    const diffStatus = !diffModeOn || !workingChanges || !activeRel ? null
      : !workingChanges.repo ? 'not a git repository'
      : showChangesView ? `${changedFiles.length} file${changedFiles.length === 1 ? '' : 's'} changed since HEAD`
      : activeHasChanges ? 'editing'
      : 'no changes in this file';

    /** Convert an absolute file path to a workspace-relative path. */
    const toRelPath = (abs: string) => {
      if (!workspacePath) return abs;
      for (const sep of ['/', '\\']) {
        if (abs.startsWith(workspacePath + sep)) return abs.slice(workspacePath.length + 1);
      }
      return abs;
    };

    /**
     * Wiki-style navigation: open absPath as a tab, then — if in preview/summary context —
     * prefer showing a cached AI summary, fall back to preview for .md files.
     */
    const wikiNavigate = useCallback(async (absPath: string) => {
      const existing = openFiles.find(f => f.path === absPath);
      if (existing) onTabClick(existing.path);
      else onOpenFile?.(absPath);

      // Check server cache for an AI summary
      const relPath = workspacePath && absPath.startsWith(workspacePath + '/')
        ? absPath.slice(workspacePath.length + 1)
        : absPath;
      try {
        const resp = await fetch(`${API_BASE}/api/ai-summary?path=${encodeURIComponent(relPath)}`);
        const data = await resp.json() as { content: string | null };
        if (data.content) {
          onSummaryRequest?.(absPath);
          return;
        }
      } catch { /* fall through */ }
      // No cached summary — preview markdown files
      if (/\.(md|markdown)$/i.test(absPath)) onPreviewRequest?.(absPath);
    }, [openFiles, onTabClick, onOpenFile, workspacePath, onSummaryRequest, onPreviewRequest]);

    /**
     * Inline-code component for markdown rendering. Text that looks like a relative
     * file path becomes a link opening via wikiNavigate. Block code (className="language-xxx")
     * passes through unchanged.
     */
    const inlineCodeComponent = useCallback(
      ({ children, className, ...props }: React.ComponentPropsWithoutRef<'code'>) => {
        const text = String(children);
        if (!className && activeFile && looksLikePath(text)) {
          const absPath = resolveWorkspacePath(text, activeFile.path);
          return <FilePathLink {...props} path={text} onOpen={() => wikiNavigate(absPath)}>{children}</FilePathLink>;
        }
        return <code {...props} className={className}>{children}</code>;
      },
      [activeFile, wikiNavigate],
    );

    const handleMarkdownLinkClick = useCallback((event: React.MouseEvent<HTMLAnchorElement>, target: string) => {
      const isHash = target.startsWith('#');
      const isExternal = /^(https?:|mailto:)/i.test(target);
      if (isExternal) {
        event.preventDefault();
        window.open(target, '_blank', 'noopener,noreferrer');
        return;
      }
      if (isHash || !activeFile?.path) return;
      event.preventDefault();
      const [pathPart, hash] = target.split('#', 2);
      const absPath = resolveWorkspacePath(pathPart, activeFile.path);
      if (editorView === 'preview' || editorView === 'summary') {
        void wikiNavigate(absPath);
      } else {
        const targetFile = openFiles.find(f => f.path === absPath);
        if (targetFile) onTabClick(targetFile.path);
        else onOpenFile?.(absPath);
      }
      if (hash) {
        window.setTimeout(() => {
          const heading = document.getElementById(hash);
          heading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 0);
      }
    }, [activeFile?.path, editorView, openFiles, onTabClick, onOpenFile, wikiNavigate]);

    return (
      <div
        ref={containerRef}
        className="panel-card"
        data-joined-right={joinedRight ? 'true' : undefined}
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          background: 'var(--color-bg-editor)',
          minWidth: 0,
          position: 'relative',
        }}
      >
        <EditorTabs
          openFiles={openFiles}
          activeFilePath={activeFilePath}
          onTabClick={onTabClick}
          onTabClose={onTabClose}
          onTabReorder={onTabReorder}
        />

        {/* ── Breadcrumb ── */}
        {activeFile && (() => {
          let segments: string[];
          if (activeFile.isUrl) {
            segments = [activeFile.url ?? activeFile.name];
          } else if (activeFile.isSettings) {
            segments = [activeFile.name];
          } else {
            const displayPath = workspacePath && activeFile.path.startsWith(workspacePath + '/')
              ? activeFile.path.slice(workspacePath.length + 1)
              : activeFile.path;
            segments = displayPath.split('/').filter(Boolean);
          }
          return (
            <div style={{
              display: 'flex',
              alignItems: 'center',
              height: 24,
              flexShrink: 0,
              background: 'var(--color-bg-editor)',
              borderBottom: '1px solid var(--color-border)',
            }}>
              {/* Scrollable path segments */}
              <div style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                padding: '0 8px 0 12px',
                overflowX: 'auto',
                overflowY: 'hidden',
                scrollbarWidth: 'none',
                whiteSpace: 'nowrap',
                gap: 4,
                fontSize: 12,
                fontFamily: "'Cascadia Code', 'Fira Code', Menlo, monospace",
                minWidth: 0,
              }}>
                {segments.map((seg, i) => {
                  const isLast = i === segments.length - 1;
                  return (
                    <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                      {i > 0 && (
                        <span style={{ color: 'var(--color-text-secondary)', opacity: 0.4, userSelect: 'none' }}>›</span>
                      )}
                      <span style={{
                        color: isLast ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
                        fontWeight: isLast ? 500 : 400,
                      }}>
                        {seg}
                      </span>
                    </span>
                  );
                })}
              </div>
              {/* Back / forward (File Mode) or modified-file (Diff Mode) navigation pills */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, paddingRight: 8, flexShrink: 0 }}>
                {diffNavActive && changedFiles.length > 0 && (
                  <span
                    data-testid="diff-nav-position"
                    style={{
                      fontSize: 11,
                      color: 'var(--color-text-secondary)',
                      fontVariantNumeric: 'tabular-nums',
                      marginRight: 2,
                      userSelect: 'none',
                    }}
                  >
                    {currentDiffIndex >= 0 ? `${currentDiffIndex + 1}/${changedFiles.length}` : `${changedFiles.length} modified`}
                  </span>
                )}
                {(() => {
                  const canStepDiff = changedFiles.length > 1 || (changedFiles.length === 1 && currentDiffIndex === -1);
                  const prevTarget = canStepDiff
                    ? changedFiles[currentDiffIndex === -1 ? changedFiles.length - 1 : (currentDiffIndex - 1 + changedFiles.length) % changedFiles.length]
                    : null;
                  const nextTarget = canStepDiff
                    ? changedFiles[currentDiffIndex === -1 ? 0 : (currentDiffIndex + 1) % changedFiles.length]
                    : null;
                  const navButtons = diffNavActive
                    ? [
                        {
                          dir: 'back',
                          label: '←',
                          title: prevTarget ? `Previous modified file (${prevTarget.path})` : (changedFiles.length === 0 ? 'No modified files' : 'Only one modified file'),
                          enabled: canStepDiff,
                          handler: () => stepModifiedFile(-1),
                        },
                        {
                          dir: 'fwd',
                          label: '→',
                          title: nextTarget ? `Next modified file (${nextTarget.path})` : (changedFiles.length === 0 ? 'No modified files' : 'Only one modified file'),
                          enabled: canStepDiff,
                          handler: () => stepModifiedFile(1),
                        },
                      ]
                    : [
                        { dir: 'back', label: '←', title: 'Go back', enabled: !!canGoBack, handler: onGoBack },
                        { dir: 'fwd',  label: '→', title: 'Go forward', enabled: !!canGoForward, handler: onGoForward },
                      ];
                  return navButtons.map(({ dir, label, title, enabled, handler }) => (
                    <button
                      key={dir}
                      disabled={!enabled}
                      onClick={handler}
                      title={title}
                      aria-label={title}
                      style={{
                        background: enabled ? 'var(--tone-accent-bg)' : 'var(--tone-neutral-bg)',
                        border: 'none',
                        borderRadius: 'var(--radius-pill)',
                        color: enabled ? 'var(--tone-accent-fg)' : 'var(--tone-neutral-fg)',
                        opacity: enabled ? 1 : 0.4,
                        cursor: enabled ? 'pointer' : 'default',
                        fontSize: 12,
                        fontWeight: enabled ? 700 : 400,
                        padding: '0 8px',
                        height: 18,
                        lineHeight: '18px',
                        userSelect: 'none',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                      onMouseEnter={e => { if (enabled) e.currentTarget.style.background = 'var(--color-bg-selected)'; }}
                      onMouseLeave={e => { if (enabled) e.currentTarget.style.background = 'var(--tone-accent-bg)'; }}
                    >
                      {label}
                    </button>
                  ));
                })()}
              </div>
            </div>
          );
        })()}

        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <div style={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden' }}>

          {/* ── Content area ── */}
          {activeFile ? (
            activeFile.plan ? (
              <PlanView {...activeFile.plan} />
            ) : activeFile.isSettings ? (
              <SettingsPage workspacePath={workspacePath} onRunInTerminal={onRunInTerminal} sectionRequest={settingsSectionRequest} />

            ) : activeFile.isImage ? (
              <ImageViewer path={activeFile.path} name={activeFile.name} />

            ) : activeFile.isPdf ? (
              <PdfViewer path={activeFile.path} name={activeFile.name} />

            ) : activeFile.isUrl ? (
              <iframe
                src={activeFile.url}
                style={{ width: '100%', height: '100%', border: 'none' }}
                title={activeFile.name}
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
              />

            ) : editorView === 'summary' ? (
              /* AI Summary view */
              <div
                ref={summaryRef}
                onScroll={e => {
                  trackActiveHeading(e.currentTarget);
                  const el = e.currentTarget;
                  const scrollable = el.scrollHeight - el.clientHeight;
                  const pct = scrollable > 0 ? el.scrollTop / scrollable : 0;
                  scrollPercentageRef.current = pct;
                  if (activeFile?.path) scrollByPathRef.current.set(activeFile.path, pct);
                }}
                className="md-preview"
                style={{
                  height: '100%', overflow: 'auto',
                  padding: '24px 32px',
                  color: 'var(--color-text-primary)',
                  fontSize: 14, lineHeight: 1.7,
                  boxSizing: 'border-box',
                }}
              >
                {/* Header row */}
                <div style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  marginBottom: 16, gap: 8,
                }}>
                  <span style={{
                    fontSize: 11, color: 'var(--color-text-secondary)',
                    fontFamily: 'monospace',
                    display: 'flex', alignItems: 'center', gap: 4,
                  }}>
                    {activeFile.isDirectory && (
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" style={{ flexShrink: 0, color: 'var(--color-folder)' }} aria-hidden="true">
                        <path d="M.54 3.87L.5 3a2 2 0 0 1 2-2h3.19a2 2 0 0 1 1.45.63l.41.44H14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V5.07a2.5 2.5 0 0 0 .54-1.2z" />
                      </svg>
                    )}
                    {toRelPath(activeFile.path)}
                    {activeFile.isDirectory && <span style={{ color: 'var(--color-text-secondary)', fontFamily: 'sans-serif', fontStyle: 'italic' }}> — directory summary</span>}
                  </span>
                  {!summaryLoading && (summaryContent || summaryError) && (
                    <button
                      onClick={handleRegenerateSummary}
                      title={summaryObsolete ? 'Summary is outdated — file has changed since it was generated' : 'Regenerate summary'}
                      style={{
                        background: summaryObsolete ? 'var(--tone-warning-bg)' : 'var(--tone-neutral-bg)',
                        border: 'none',
                        borderRadius: 'var(--radius-pill)',
                        color: summaryObsolete ? 'var(--tone-warning-fg)' : 'var(--tone-neutral-fg)',
                        fontSize: 11, fontWeight: 500, padding: '3px 10px', cursor: 'pointer', flexShrink: 0,
                      }}
                    >
                      ↺ Regenerate{summaryObsolete ? ' (Obsolete)' : ''}
                    </button>
                  )}
                </div>

                {/* Spinner */}
                {summaryLoading && !summaryContent && (
                  <div style={{ color: 'var(--color-text-secondary)', fontStyle: 'italic', fontSize: 13 }}>
                    Generating summary…
                  </div>
                )}

                {/* Error */}
                {summaryError && (
                  <div style={{
                    padding: '8px 12px', background: 'var(--tone-error-bg)',
                    color: 'var(--tone-error-fg)', borderRadius: 'var(--radius-sm)', fontSize: 12, marginBottom: 12,
                  }}>
                    {summaryError}
                  </div>
                )}

                {/* Streaming / cached markdown */}
                {summaryContent && (
                  <MarkdownRenderer
                    content={summaryContent}
                    activeFilePath={activeFile.path}
                    inlineCodeComponent={inlineCodeComponent}
                    onLinkClick={handleMarkdownLinkClick}
                  />
                )}
              </div>

            ) : editorView === 'preview' && isPreviewable(activeFile.path) ? (
              /* Markdown / HTML preview */
              activeFile.path.endsWith('.md') ? (
                <div
                  ref={previewRef}
                  onScroll={e => { captureScrollPercentage(); trackActiveHeading(e.currentTarget); }}
                  className="md-preview"
                  style={{
                    height: '100%', overflow: 'auto',
                    padding: '24px 32px',
                    color: 'var(--color-text-primary)',
                    fontSize: 14, lineHeight: 1.7,
                    boxSizing: 'border-box',
                  }}
                >
                  <MarkdownRenderer
                    content={activeFile.content ?? ''}
                    activeFilePath={activeFile.path}
                    inlineCodeComponent={inlineCodeComponent}
                    onLinkClick={handleMarkdownLinkClick}
                  />
                </div>
              ) : (
                <iframe
                  srcDoc={activeFile.content}
                  sandbox="allow-scripts"
                  style={{ width: '100%', height: '100%', border: 'none', background: '#fff' }}
                  title="HTML preview"
                />
              )

            ) : editorView === 'conflicts' ? (
              /* Merge conflict resolver */
              <div style={{ position: 'absolute', inset: 0, zIndex: 5, background: 'var(--color-bg-editor)' }}>
                <MergeConflictView
                  conflictContent={activeFile.content ?? ''}
                  filePath={activeFile.path}
                  language={activeFile.language ?? 'plaintext'}
                  theme={document.documentElement.dataset.theme === 'light' ? 'light' : 'vs-dark'}
                  onSaved={(resolved) => {
                    onContentChange(activeFile.path, resolved);
                    setEditorView('source');
                  }}
                  onClose={() => setEditorView('source')}
                />
              </div>

            ) : activeFile.isDirectory ? null : showChangesView && workingChanges ? (
              <ChangesView ref={changesViewRef} diff={workingChanges} focus={changesFocus} onOpenLine={openFromChanges} />
            ) : showUnchangedNotice ? (
              <div
                data-testid="unchanged-file-notice"
                style={{
                  height: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 24,
                  boxSizing: 'border-box',
                  background: 'var(--color-bg-editor)',
                }}
              >
                <div style={{
                  maxWidth: 420,
                  width: '100%',
                  padding: '24px 28px',
                  borderRadius: 'var(--radius-lg)',
                  border: '1px solid var(--color-border)',
                  background: 'var(--color-bg-sidebar)',
                  textAlign: 'center',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 12,
                }}>
                  <FileCheck2 size={28} style={{ color: 'var(--color-text-secondary)', opacity: 0.85 }} aria-hidden="true" />
                  <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--color-text-primary)' }}>
                    No changes made to this file
                  </div>
                  <div style={{ fontSize: 12.5, lineHeight: 1.55, color: 'var(--color-text-secondary)' }}>
                    <code style={{
                      fontFamily: "'Cascadia Code', 'Fira Code', Menlo, monospace",
                      fontSize: 11.5,
                      color: 'var(--color-text-primary)',
                      background: 'var(--tone-neutral-bg)',
                      padding: '1px 5px',
                      borderRadius: 4,
                    }}>
                      {activeRel}
                    </code>{' '}
                    has no uncommitted changes since HEAD. You are currently in Diff Mode.
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 4 }}>
                    <button
                      type="button"
                      onClick={() => setShowUnchangedFile(true)}
                      style={{
                        padding: '6px 14px',
                        fontSize: 12,
                        fontWeight: 600,
                        borderRadius: 'var(--radius-pill)',
                        border: 'none',
                        cursor: 'pointer',
                        background: 'var(--color-accent)',
                        color: '#fff',
                      }}
                    >
                      Continue
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenSettings?.('editor')}
                      style={{
                        padding: '6px 14px',
                        fontSize: 12,
                        fontWeight: 500,
                        borderRadius: 'var(--radius-pill)',
                        border: '1px solid var(--color-border)',
                        cursor: 'pointer',
                        background: 'var(--color-bg-editor)',
                        color: 'var(--color-text-primary)',
                      }}
                    >
                      Switch to File Mode
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              /* Monaco source editor */
              <MonacoEditor
                key={activeFile.path}
                file={activeFile}
                onContentChange={onContentChange}
                diffData={diffData}
                onActivity={onActivity}
                vimMode={vimEnabled}
                onEditorMount={mountSourceEditor}
                onAfterRevert={() => {
                  // Monaco's onChange fires synchronously from executeEdits, so
                  // content state updates in the same microtask batch. A short
                  // delay lets React flush before we read contentRef in refreshDiff.
                  setTimeout(refreshDiff, 50);
                }}
              />
            )
          ) : (
            <WelcomeScreen diffMode={viewMode === 'diff'} />
          )}
          </div>

          {activeFile && (showConflictsButton || showPreviewButton || showSummaryButton || showVimButton || (diffStatus && editorView === 'source')) && (
            <div style={{
              display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 6,
              height: 28, padding: '0 8px', flexShrink: 0,
              background: 'var(--color-bg-editor)', borderTop: '1px solid var(--color-border)',
            }}>
              {diffStatus && editorView === 'source' && (
                <span style={{ marginRight: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <span data-testid="diff-status" title="Diff Mode shows uncommitted changes against git HEAD. Switch in Settings → Editor → View mode." style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                    Diff Mode · {diffStatus}
                  </span>
                  {activeFile && activeHasChanges && editingFromChanges.has(activeFile.path) && (
                    <button style={btnStyle} onClick={() => setEditingFromChanges(prev => { const next = new Set(prev); next.delete(activeFile.path); return next; })}>
                      Back to changes
                    </button>
                  )}
                  {!activeHasChanges && changedFiles.length > 0 && !showChangesView && !showUnchangedNotice && (
                    <button style={btnStyle} onClick={() => setShowChangesAnyway(true)}>View all changes ({changedFiles.length})</button>
                  )}
                  {showChangesAnyway && !activeHasChanges && (
                    <button style={btnStyle} onClick={() => { setShowChangesAnyway(false); setShowUnchangedFile(true); }}>Show file</button>
                  )}
                </span>
              )}
              {showConflictsButton && (
                <button
                  onClick={() => setEditorView(v => v === 'conflicts' ? 'source' : 'conflicts')}
                  title={editorView === 'conflicts' ? 'Back to source' : 'Resolve merge conflicts'}
                  style={{
                    ...btnStyle,
                    background: editorView === 'conflicts' ? 'var(--tone-accent-bg)' : 'var(--tone-warning-bg)',
                    color: editorView === 'conflicts' ? 'var(--tone-accent-fg)' : 'var(--tone-warning-fg)',
                  }}
                >
                  {editorView === 'conflicts' ? 'Source' : 'Conflicts'}
                </button>
              )}
              {showPreviewButton && editorView !== 'summary' && editorView !== 'conflicts' && (
                <button
                  onClick={() => { captureScrollPercentage(); setEditorView(v => v === 'preview' ? 'source' : 'preview'); }}
                  title={editorView === 'preview' ? 'Switch to source' : 'Switch to preview'}
                  style={{
                    ...btnStyle,
                    background: editorView === 'preview' ? 'var(--tone-accent-bg)' : 'var(--tone-neutral-bg)',
                    color: editorView === 'preview' ? 'var(--tone-accent-fg)' : 'var(--tone-neutral-fg)',
                  }}
                >
                  {editorView === 'preview' ? 'Source' : 'Preview'}
                </button>
              )}
              {showSummaryButton && editorView !== 'conflicts' && (
                <button
                  onClick={() => editorView === 'summary' ? setEditorView('source') : handleSwitchToSummary()}
                  title={editorView === 'summary' ? 'Back to source' : hasCachedSummary ? (cachedSummaryObsolete ? 'Cached summary is outdated — file has changed' : 'View cached summary') : 'Generate AI summary'}
                  style={{
                    ...btnStyle,
                    background: editorView === 'summary'
                      ? 'var(--tone-accent-bg)'
                      : cachedSummaryObsolete ? 'var(--tone-warning-bg)' : 'var(--tone-neutral-bg)',
                    color: editorView === 'summary'
                      ? 'var(--tone-accent-fg)'
                      : cachedSummaryObsolete ? 'var(--tone-warning-fg)' : 'var(--tone-neutral-fg)',
                  }}
                >
                  {editorView === 'summary' ? 'Source' : hasCachedSummary ? 'View Summary' : 'Generate Summary'}
                </button>
              )}
              {showVimButton && (
                <button
                  onClick={() => setVimByPath(prev => ({ ...prev, [activeFile.path]: !vimEnabled }))}
                  title={vimEnabled ? 'Disable Vim keybindings for this tab' : 'Enable Vim keybindings for this tab'}
                  style={{
                    ...btnStyle,
                    background: vimEnabled ? 'var(--tone-accent-bg)' : 'var(--tone-neutral-bg)',
                    color: vimEnabled ? 'var(--tone-accent-fg)' : 'var(--tone-neutral-fg)',
                  }}
                >
                  {vimEnabled ? 'Disable Vim' : 'Enable Vim'}
                </button>
              )}
            </div>
          )}
        </div>

        {/* ── Commit diff overlay — covers tabs + breadcrumb + content ── */}
        {activeCommitHash && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 5, background: 'var(--color-bg-editor)' }}>
            <CommitDiffView
              hash={activeCommitHash}
              theme={document.documentElement.dataset.theme === 'light' ? 'light' : 'vs-dark'}
              onClose={() => onCommitDiffClose?.()}
              onCheckout={() => onCommitCheckout?.(activeCommitHash)}
              onAddToContext={onCommitDiffAddToContext}
            />
          </div>
        )}
        {activeMeeting && (
          <LiveMeetingCard
            containerRef={containerRef}
            onClose={() => onMeetingClose?.()}
            analyserNode={meetingAnalyserNode}
            micAnalyserNode={meetingMicAnalyserNode}
            speaking={meetingSpeaking}
            isMuted={meetingMuted}
            onMuteToggle={onMeetingMuteToggle}
          />
        )}
      </div>
    );
  }
);
