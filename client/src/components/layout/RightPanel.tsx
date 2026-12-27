import { useState, useRef, useImperativeHandle, forwardRef, useCallback, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { CodingAssistant } from '../right/CodingAssistant';
import type { CodingAssistantHandle } from '../right/CodingAssistant';
import { SystemView } from '../right/SystemView';
import type { SystemViewHandle } from '../right/SystemView';
import { BuildAssistant } from '../right/BuildAssistant';
import { MeetingWhiteboard } from '../right/MeetingWhiteboard';
import { PROVIDER_ICONS, type Provider } from '../../providers';
import type { FileNode, UIBlock } from '../../types';
import { useIograms, type IogramOpenFile } from '../../hooks/useIograms';
import type { SystemGraph } from '../../api/files';

type RightTab = 'assistant' | 'build' | 'system';

export interface RightPanelHandle {
  /** Forward a cursor position to the System View for reverse lookup. */
  lookupByPosition: (absoluteFilePath: string, line: number) => void;
  /** Forward a file/folder path to the System View for reverse lookup (file-explorer click — may switch tab). */
  lookupByPath: (path: string) => void;
  /** Silently sync the active editor file to System View without switching tabs.
   *  Returns the matched node/edge name, or null if no graph / no match. */
  syncActiveFile: (path: string | null) => string | null;
  /** Inject a proactive AI message into the Coding Assistant chat. */
  injectProactiveMessage: (message: string, collectContext: () => Promise<string>, extraBlocks?: UIBlock[], replaceId?: string) => void;
  /** Show a transient "working…" bubble in the chat; returns its id (null if the assistant isn't mounted). */
  showPendingProactive: (message: string) => string | null;
  /** Start the looping yellow attention pulse on the panel border. */
  triggerPulse: () => void;
  /** Stop the pulse immediately (e.g. user started typing). */
  stopPulse: () => void;
  /** Forward an editor keypress to the Coding Assistant to arm the progress watch. */
  notifyEditorActivity: () => void;
  /** Switch the right panel to the System View tab. */
  openSystemView: () => void;
}

interface RightPanelProps {
  width: number;
  animated?: boolean;
  workspacePath: string | null;
  activeFilePath: string | null;
  /** Workspace files open in the editor; they pick which iogram is shown and seed new ones. */
  iogramOpenFiles: readonly IogramOpenFile[];
  onWorkspaceOpen: (path: string) => void;
  provider: Provider;
  model: string;
  setProvider: (id: string) => void;
  setModel: (id: string) => void;
  getEditorContext?: () => string | null;
  runCommandInTerminal: (cmd: string) => void;
  contextNodes: FileNode[];
  onRemoveContextNode: (path: string) => void;
  onClearContextNodes: () => void;
  onNavigateToLine?: (filePath: string, line: number, endLine?: number, startCol?: number, endCol?: number) => void;
  onOpenUrl?: (url: string) => void;
  activeSystemNode?: string | null;
  onUserTyping?: () => void;
  onMessageSent?: () => void;
  onAssistantBusyChange?: (busy: boolean) => void;
  onWatchTrigger?: () => void;
  onAssistantReply?: (text: string, hadToolUse: boolean) => void;
  onFileTreeRefresh?: () => void;
  /** Called after the saved conversation list changes (save, delete, clear). */
  onConversationsRefresh?: () => void;
  onSummaryRequest?: (filePath: string) => void;
  commitDiffContext?: { shortHash: string; content: string } | null;
  onClearCommitDiffContext?: () => void;
  /** When true, locks the panel to the Coding Assistant tab for the duration of a live meeting. */
  meetingActive?: boolean;
  /** Starts a live meeting session, optionally with prior conversation context. */
  onMeetingStart?: (context?: string) => void;
  /** Error message from the live meeting hook, if any. */
  meetingError?: string | null;
  /** Current shared whiteboard content (shown during live meetings). */
  whiteboardContent?: string;
  /** Append text to the shared whiteboard. */
  onWhiteboardAppend?: (text: string) => void;
  /** Clear the shared whiteboard. */
  onWhiteboardClear?: () => void;
}

export const RightPanel = forwardRef<RightPanelHandle, RightPanelProps>(
function RightPanel({ width, animated, workspacePath, activeFilePath, iogramOpenFiles, onWorkspaceOpen, provider, model, setProvider, setModel, getEditorContext, runCommandInTerminal, contextNodes, onRemoveContextNode, onClearContextNodes, onNavigateToLine, onOpenUrl, activeSystemNode, onUserTyping, onMessageSent, onAssistantBusyChange, onWatchTrigger, onAssistantReply, onFileTreeRefresh, onConversationsRefresh, onSummaryRequest, commitDiffContext, onClearCommitDiffContext, meetingActive, onMeetingStart, meetingError, whiteboardContent, onWhiteboardAppend, onWhiteboardClear }, ref) {
  const [activeTab, setActiveTab] = useState<RightTab>('assistant');
  const panelRef             = useRef<HTMLDivElement>(null);
  const pulseAutoStopRef     = useRef<ReturnType<typeof setTimeout> | null>(null);
  const systemViewRef        = useRef<SystemViewHandle>(null);
  const codingAssistantRef   = useRef<CodingAssistantHandle>(null);
  // Unsaved edits or a generation in progress keep the shown iogram from switching under the user.
  const [systemViewBusy, setSystemViewBusy] = useState(false);
  const iograms = useIograms(workspacePath, iogramOpenFiles, systemViewBusy);
  const { graph, setGraph } = iograms;
  const handleGraphChange = useCallback((nextGraph: SystemGraph) => setGraph(nextGraph), [setGraph]);

  useEffect(() => {
    if (activeTab === 'assistant') {
      codingAssistantRef.current?.focus();
    } else if (activeTab === 'system') {
      iograms.refreshGitSource();
    }
  }, [activeTab, iograms.refreshGitSource]);

  // Lock to Coding Assistant for the duration of a live meeting.
  useEffect(() => {
    if (meetingActive) setActiveTab('assistant');
  }, [meetingActive]);

  // Switch to the Conversation tab when a Diff Mode attribution chip jumps to a tool call.
  useEffect(() => {
    const onReveal = () => {
      flushSync(() => setActiveTab('assistant'));
    };
    window.addEventListener('iodine:reveal-tool-call', onReveal);
    return () => window.removeEventListener('iodine:reveal-tool-call', onReveal);
  }, []);

  const handleOpenNode = useCallback((_nodeName: string, _nodeId?: string) => {
    // flushSync commits the tab switch synchronously so the SVG has real
    // clientWidth/clientHeight before focusSelected reads them.
    flushSync(() => setActiveTab('system'));
    systemViewRef.current?.focusSelected();
  }, []);

  useImperativeHandle(ref, () => ({
    lookupByPosition: (absoluteFilePath: string, line: number) => {
      const matched = systemViewRef.current?.lookupByPosition(absoluteFilePath, line) ?? false;
      if (matched && activeTab !== 'assistant') setActiveTab('system');
    },
    lookupByPath: (path: string) => {
      if (!systemViewRef.current?.hasGraph()) return;
      if (activeTab === 'system') {
        // Already visible — select + pan with real dimensions.
        systemViewRef.current.lookupByPath(path);
      } else if (activeTab !== 'assistant') {
        // Hidden but will switch — select now, switch tab (flushSync), then pan.
        systemViewRef.current.selectByPath(path);
        flushSync(() => setActiveTab('system'));
        systemViewRef.current.focusSelected();
      } else {
        // On Coding Assistant — just update selection silently, no tab switch.
        systemViewRef.current.selectByPath(path);
      }
    },
    syncActiveFile: (path: string | null) => {
      if (!path || !systemViewRef.current?.hasGraph()) return null;
      if (activeTab === 'system') {
        // Tab is visible — lookupByPath does select + pan with live SVG dimensions.
        return systemViewRef.current.lookupByPath(path);
      }
      // Tab hidden — select only (can't pan; SVG has no rendered dimensions).
      return systemViewRef.current.selectByPath(path);
    },
    injectProactiveMessage: (message, collectContext, extraBlocks, replaceId) => {
      codingAssistantRef.current?.injectProactiveMessage(message, collectContext, extraBlocks, replaceId);
    },
    showPendingProactive: (message) => codingAssistantRef.current?.showPendingProactive(message) ?? null,
    triggerPulse: () => {
      const el = panelRef.current;
      if (!el) return;
      // Remove, force reflow, re-add — guarantees animation restart even on repeat triggers.
      el.classList.remove('proactive-pulse');
      void el.offsetWidth;
      el.classList.add('proactive-pulse');
      // Auto-stop after 10 seconds if the user hasn't responded.
      if (pulseAutoStopRef.current) clearTimeout(pulseAutoStopRef.current);
      pulseAutoStopRef.current = setTimeout(() => {
        panelRef.current?.classList.remove('proactive-pulse');
      }, 10_000);
    },
    stopPulse: () => {
      if (pulseAutoStopRef.current) clearTimeout(pulseAutoStopRef.current);
      panelRef.current?.classList.remove('proactive-pulse');
    },
    notifyEditorActivity: () => {
      codingAssistantRef.current?.notifyEditorActivity();
    },
    openSystemView: () => {
      setActiveTab('system');
    },
  }), [activeTab]);

  const modelLabel = provider.models.find(m => m.id === model)?.label ?? model;

  const renderModelInfo = () => (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        padding: '6px 10px',
        borderBottom: '1px solid var(--color-border)',
        background: 'var(--color-bg-right-panel)',
        flexShrink: 0,
      }}
    >
      <span
        data-testid="model-info-pill"
        title={`${provider.label} ${modelLabel}`}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '3px 10px 3px 8px',
          borderRadius: 'var(--radius-pill)',
          background: 'var(--tone-neutral-bg)',
          color: 'var(--tone-neutral-fg)',
          fontSize: 11.5,
          lineHeight: 1.3,
          maxWidth: '100%',
          minWidth: 0,
        }}
      >
        {PROVIDER_ICONS[provider.id] && (
          <img
            src={PROVIDER_ICONS[provider.id]}
            alt=""
            aria-hidden="true"
            className={`provider-logo provider-logo--${provider.id}`}
          />
        )}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <strong style={{ fontWeight: 600 }}>{provider.label}</strong> {modelLabel}
        </span>
      </span>
    </div>
  );

  return (
    <div
      ref={panelRef}
      className="panel-card"
      style={{
        width,
        background: 'var(--color-bg-right-panel)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        flexShrink: 0,
        transition: animated ? 'width 320ms cubic-bezier(0.4, 0, 0.2, 1)' : undefined,
      }}
    >
      {/* Tab strip */}
      <div
        style={{
          height: 35,
          display: 'flex',
          alignItems: 'stretch',
          gap: 3,
          padding: 3,
          background: 'var(--color-bg-tab-inactive)',
          flexShrink: 0,
        }}
      >
        {([
          { id: 'assistant', label: 'Conversation' },
          { id: 'build',     label: 'Build' },
          { id: 'system',    label: 'Iogram' },
        ] as { id: RightTab; label: string }[]).map(tab => {
          const locked = meetingActive && tab.id !== 'assistant';
          return (
            <button
              key={tab.id}
              className="right-panel-tab"
              aria-selected={activeTab === tab.id}
              onClick={() => { if (!locked) setActiveTab(tab.id); }}
              disabled={locked}
              style={{
                background: activeTab === tab.id ? 'var(--color-bg-right-panel)' : 'transparent',
                border: 'none',
                borderRadius: 'var(--radius-sm)',
                cursor: locked ? 'not-allowed' : 'pointer',
                padding: '0 12px',
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: '0.04em',
                textTransform: 'uppercase',
                color: activeTab === tab.id ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
                opacity: locked ? 0.3 : 1,
                flexShrink: 0,
                whiteSpace: 'nowrap',
                flex: 1,
                display: 'flex',
                alignItems: 'center',
              }}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Model info section - only show for non-assistant tabs */}
      {activeTab !== 'assistant' && renderModelInfo()}

      {/* Tab content - keep all components mounted to preserve state */}
      <div style={{ flex: 1, display: activeTab === 'system' ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden' }}>
        <SystemView ref={systemViewRef} workspacePath={workspacePath} provider={provider} model={model}
          graph={graph} graphKey={iograms.graphKey} graphLoaded={iograms.loaded} saving={iograms.saving} saveError={iograms.saveError}
          onGraphChange={handleGraphChange} onSave={iograms.save} onNavigateToLine={onNavigateToLine}
          iograms={iograms.iograms} selected={iograms.selected} suggestion={iograms.suggestion} contextTier={iograms.contextTier}
          gitSource={iograms.gitSource}
          getContextInput={iograms.contextInput} onCreate={iograms.create} onSelect={iograms.select}
          onShowMenu={iograms.showMenu} onDelete={iograms.remove} onBusyChange={setSystemViewBusy} />
      </div>

      <div style={{ flex: 1, display: activeTab === 'build' ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden' }}>
        <BuildAssistant workspacePath={workspacePath} provider={provider} model={model} runCommandInTerminal={runCommandInTerminal} onOpenUrl={onOpenUrl} />
      </div>

      <div style={{ flex: 1, display: activeTab === 'assistant' ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden' }}>
        {/* Whiteboard fills the full content area during live meetings; chat stays mounted but hidden */}
        {meetingActive && (
          <MeetingWhiteboard
            content={whiteboardContent ?? ''}
            onAppend={onWhiteboardAppend ?? (() => {})}
            onClear={onWhiteboardClear}
          />
        )}
        <div style={{ flex: 1, display: meetingActive ? 'none' : 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <CodingAssistant ref={codingAssistantRef} workspacePath={workspacePath} activeFilePath={activeFilePath} onWorkspaceOpen={onWorkspaceOpen}
          provider={provider} model={model} setProvider={setProvider} setModel={setModel} getEditorContext={getEditorContext}
          runCommandInTerminal={runCommandInTerminal}
          contextNodes={contextNodes} onRemoveContextNode={onRemoveContextNode} onClearContextNodes={onClearContextNodes}
          onNavigateToLine={onNavigateToLine} onOpenNode={handleOpenNode} activeSystemNode={activeSystemNode}
          graph={graph} onOpenIogram={() => setActiveTab('system')}
          onUserTyping={() => { if (pulseAutoStopRef.current) clearTimeout(pulseAutoStopRef.current); panelRef.current?.classList.remove('proactive-pulse'); onUserTyping?.(); }}
          onMessageSent={onMessageSent}
          onAssistantBusyChange={onAssistantBusyChange}
          onWatchTrigger={onWatchTrigger}
          onAssistantReply={onAssistantReply}
          onFileTreeRefresh={onFileTreeRefresh}
          onConversationsRefresh={onConversationsRefresh}
          onSummaryRequest={onSummaryRequest}
          commitDiffContext={commitDiffContext}
          onClearCommitDiffContext={onClearCommitDiffContext}
          meetingActive={meetingActive}
          onMeetingStart={onMeetingStart}
          meetingError={meetingError} />
        </div>
      </div>
    </div>
  );
});
RightPanel.displayName = 'RightPanel';
