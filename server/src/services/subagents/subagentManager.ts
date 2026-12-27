import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { ChatMessage } from '../chatAttachments';
import {
  type ConversationRecord,
  type SubagentForkContext,
  type SubagentRuntimeKind,
  type SubagentStatus,
  type SubagentTaskUpdate,
  conversationsDir,
  isValidId,
  readAllConversations,
  saveConversationRecord,
} from '../conversationStore';
import { isPlanning, onPlanningModeChange, planningTool } from '../planning';
import { executeTool, type ToolResult } from '../fileTools';
import {
  beginCommandCapture,
  clearPendingCliWritesForConversation,
  endCommandCapture,
  onCliToolCall,
  onCliToolResult,
  type AttributionRuntimeKind,
  type AttributionWriterContext,
} from '../attribution';
import { holdAgentLock } from '../agentLock';
import {
  FILE_CONFLICT_GUARDED_TOOLS,
  FileConflictGuard,
  canonicalizeWorkspaceFilePath,
  formatInstructionSnippet,
  type GuardedFileToolName,
} from './fileConflictGuard';
import { syncClaudeCodeSessionRecord } from './claudeCode';
import { syncAntigravitySessionRecord } from './antigravity';
import {
  buildQuotaRecommendation,
  checkAntigravityQuota,
  checkClaudeCodeQuota,
  collectEnabledCliQuotas,
  type CliQuotaSnapshot,
} from './quota';
import { buildSubagentSystemPrompt } from './subagentPrompt';
import { defaultSubagentRuntimeRegistry, type SubagentRuntimeRegistry } from './runtimeRegistry';
import {
  ANTIGRAVITY_MODEL_ID,
  ANTIGRAVITY_MODEL_SPEC,
  CLAUDE_CODE_MODEL_ID,
  CLAUDE_CODE_MODEL_SPEC,
  computeAllowedSubagentTools,
  normalizeDelegationLevel,
  resolveAntigravityGeminiModel,
  resolveClaudeCodeModel,
  resolveLocalModelForRole,
  resolveSubagentModel,
  roleDelegationLevel,
  type ExistingSubagentSummary,
  type SubagentConfig,
  type SubagentHandle,
  type SubagentModelSpec,
  type SubagentRole,
  type SubagentTurnResult,
} from './types';

interface ManagedSubagent {
  record: ConversationRecord;
  handle: SubagentHandle | null;
  pendingHandle: Promise<SubagentHandle> | null;
  activeTurn: Promise<SubagentTurnResult> | null;
  lastResponse: string;
  lastError?: string;
  /** The root agent started this turn and hasn't received its result yet. */
  uncollected: boolean;
  /** A "Subagent finished" notice was already queued for the current turn. */
  notified: boolean;
}

export interface SubagentManagerOptions {
  rootConversationId: string;
  workspacePath: string;
  config: SubagentConfig;
  allToolNames: readonly string[];
  redactSecrets: boolean;
  registry?: SubagentRuntimeRegistry;
  cacheRoot?: string;
  claudeProjectsDir?: string;
  antigravityBrainDirs?: readonly string[];
  quotaOptions?: {
    agyExecutable?: string;
    claudeExecutable?: string;
    cacheRoot?: string;
  };
  onSubagentUpdate?: (record: ConversationRecord) => void;
  onPlanUpdated?: (plan: { body: string; revision: string; focus: boolean }) => void;
  /** Dispose once no turn, subagent or undelivered notice remains. Set for managers shared across chat turns. */
  autoDisposeWhenIdle?: boolean;
}

/** A running subagent turn is aborted after this long. */
export const MAX_SUBAGENT_TURN_MS = 60 * 60 * 1000;

function normalizeUiMessagesForDisk(uiMessages: unknown[]): unknown[] {
  return uiMessages.map(msg => {
    if (!msg || typeof msg !== 'object') return msg;
    const m = msg as Record<string, unknown>;
    if (m.role !== 'assistant' || !Array.isArray(m.blocks)) return msg;
    return {
      ...m,
      isStreaming: false,
      blocks: m.blocks.map(b => {
        if (b && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool') {
          return { ...(b as Record<string, unknown>), pending: false };
        }
        return b;
      }),
    };
  });
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

/**
 * Coordinates the entire subagent tree for a single root conversation:
 * - Enforces pre-approval gate, maxDepth, maxSubagents, and parent↔immediate-child isolation.
 * - Supports both inline blocking (`wait: true`) and parallel (`wait: false` + `wait_subagent`) execution.
 * - Serializes every subagent conversation to disk and emits live UI snapshots.
 * - Routes signed plan task updates from subagents through the single root coordinator.
 */
const activeManagers = new Set<SubagentManager>();

export type SubagentEventName = 'subagent_update' | 'plan_updated' | 'subagent_finished';
export type SubagentEventListener = (event: SubagentEventName, data: unknown) => void;

export interface SubagentFinishedNotice {
  subagentId: string;
  summary: string;
  status: SubagentStatus;
  error?: string;
}

interface SubagentEventSubscriber {
  listener: SubagentEventListener;
  notifications: boolean;
}

const NOTICE_FLUSH_DELAY_MS = 250;
const managersByKey = new Map<string, SubagentManager>();
const subscribersByKey = new Map<string, Set<SubagentEventSubscriber>>();

function managerKey(workspacePath: string, rootConversationId: string): string {
  return `${workspacePath}\0${rootConversationId}`;
}

function emitSubagentEvent(key: string, event: SubagentEventName, data: unknown): boolean {
  let delivered = false;
  for (const subscriber of Array.from(subscribersByKey.get(key) ?? [])) {
    if (event === 'subagent_finished' && !subscriber.notifications) continue;
    try {
      subscriber.listener(event, data);
      delivered = true;
    } catch {
      // A closed stream must not break the others.
    }
  }
  return delivered;
}

/**
 * Returns the live manager for this root conversation, or creates one. Managers outlive chat
 * turns, so subagents started with `wait: false` keep running after the parent's turn ends. An
 * idle manager disposes itself, and the next turn creates a fresh one from disk.
 */
export function getOrCreateSubagentManager(options: SubagentManagerOptions): SubagentManager {
  const existing = managersByKey.get(managerKey(options.workspacePath, options.rootConversationId));
  if (existing && !existing.isDisposed) {
    existing.updateTurnSettings(options);
    return existing;
  }
  return new SubagentManager({ ...options, autoDisposeWhenIdle: true });
}

export function findSubagentManager(workspacePath: string, rootConversationId: string): SubagentManager | undefined {
  const manager = managersByKey.get(managerKey(workspacePath, rootConversationId));
  return manager && !manager.isDisposed ? manager : undefined;
}

/**
 * Listens to a root conversation's subagent events, whether or not its manager exists yet.
 * Only subscribers with `notifications` receive `subagent_finished`, and subscribing with it
 * delivers any notices that were waiting for a listener, shortly after it connects.
 */
export function subscribeSubagentEvents(
  workspacePath: string,
  rootConversationId: string,
  listener: SubagentEventListener,
  { notifications = false }: { notifications?: boolean } = {},
): () => void {
  const key = managerKey(workspacePath, rootConversationId);
  const subscriber: SubagentEventSubscriber = { listener, notifications };
  let subscribers = subscribersByKey.get(key);
  if (!subscribers) {
    subscribers = new Set();
    subscribersByKey.set(key, subscribers);
  }
  subscribers.add(subscriber);
  // Deliver waiting notices after a beat, so a stream that closes right away (React strict
  // mode, a quick reload) doesn't take them with it.
  if (notifications) {
    setTimeout(() => managersByKey.get(key)?.flushNotifications(), NOTICE_FLUSH_DELAY_MS).unref?.();
  }
  return () => {
    subscribers!.delete(subscriber);
    if (subscribers!.size === 0 && subscribersByKey.get(key) === subscribers) subscribersByKey.delete(key);
  };
}

/** The message that wakes the parent agent when subagents it didn't wait for finish. */
export function formatSubagentFinishedMessage(notices: readonly SubagentFinishedNotice[]): string {
  const line = (n: SubagentFinishedNotice) => {
    const error = n.error ? `: ${n.error.length > 200 ? `${n.error.slice(0, 200)}…` : n.error}` : '';
    return `"${n.summary}" (${n.subagentId}, ${n.status}${error})`;
  };
  if (notices.length === 1) {
    return `Subagent finished: ${line(notices[0])}. Call wait_subagent with its ID to collect the result.`;
  }
  return `Subagents finished:\n${notices.map(n => `- ${line(n)}`).join('\n')}\nCall wait_subagent with their IDs to collect the results.`;
}

// Entering planning mode immediately stops all running background subagents for that
// workspace so they cannot keep modifying files or running commands while planning.
onPlanningModeChange((workspacePath, entering) => {
  if (!entering) return;
  for (const manager of Array.from(activeManagers)) {
    if (manager.workspacePath === workspacePath) {
      manager.abortForPlanningMode();
    }
  }
});

/**
 * Immediately stops any running subagents belonging to `conversationId` (either a root
 * conversation or a specific subagent and its descendants) and prevents them from
 * re-persisting deleted conversation JSON files to disk.
 */
export function cancelSubagentsForConversation(workspacePath: string, conversationId: string): void {
  for (const manager of Array.from(activeManagers)) {
    if (manager.workspacePath === workspacePath) {
      manager.cancelConversation(conversationId);
    }
  }
}

/**
 * Stops all running subagents in `workspacePath` and suppresses any further disk writes
 * (called when clearing all conversations for a workspace).
 */
export function cancelAllSubagentsForWorkspace(workspacePath: string): void {
  for (const manager of Array.from(activeManagers)) {
    if (manager.workspacePath === workspacePath) {
      manager.cancelAllForClear();
    }
  }
}

/**
 * Returns true if any live SubagentManager in this server process currently has
 * an active in-flight turn for `subagentId`. Used to distinguish a genuinely running
 * subagent from a stale `'running'` status left on disk after a hard process crash.
 */
export function isSubagentActivelyRunning(workspacePath: string, subagentId: string): boolean {
  for (const manager of Array.from(activeManagers)) {
    if (manager.workspacePath === workspacePath && manager.isSessionActive(subagentId)) {
      return true;
    }
  }
  return false;
}

const EXTERNAL_CLI_WRITE_TOOL_NAMES = new Set<string>([
  'write_file',
  'edit_file',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

function extractExternalCliFilePath(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  for (const key of ['file_path', 'path', 'Path', 'TargetFile', 'target_file', 'notebook_path']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export class SubagentManager {
  private readonly sessions = new Map<string, ManagedSubagent>();
  private readonly deletedIds = new Set<string>();
  private readonly registry: SubagentRuntimeRegistry;
  private readonly fileConflictGuard = new FileConflictGuard(() => this.writeCliMarkerFiles());
  /** Claude Code / Antigravity subagent ID → JSON file listing the markers that would block it. */
  private readonly cliMarkerFiles = new Map<string, string>();
  private disposed = false;
  private suppressAllPersistence = false;
  private rootTurnActive = false;
  /** Resolves when the root agent's current (or last) turn ends. */
  private rootTurnEnded: Promise<void> | null = null;
  private resolveRootTurnEnded: (() => void) | null = null;
  /** Finished parallel subagents waiting for a listener that can wake the parent. */
  private readonly pendingNotices: SubagentFinishedNotice[] = [];

  get workspacePath(): string {
    return this.options.workspacePath;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private get key(): string {
    return managerKey(this.options.workspacePath, this.options.rootConversationId);
  }

  constructor(private readonly options: SubagentManagerOptions) {
    this.registry = options.registry ?? defaultSubagentRuntimeRegistry;
    activeManagers.add(this);
    managersByKey.set(this.key, this);
    this.hydrateExistingDescendants();
  }

  /** Applies the settings of a new chat turn to a manager reused from an earlier one. */
  updateTurnSettings(options: Pick<SubagentManagerOptions, 'config' | 'redactSecrets' | 'allToolNames'>): void {
    this.options.config = options.config;
    this.options.redactSecrets = options.redactSecrets;
    this.options.allToolNames = options.allToolNames;
  }

  private agentDisplayName(record: ConversationRecord): string {
    return `${record.summary ?? 'Subagent'} (${shortId(record.id)})`;
  }

  /** Marks the root/parent agent as actively executing a turn for concurrent file coordination. */
  beginRootTurn(instruction: string): void {
    this.rootTurnActive = true;
    this.rootTurnEnded = new Promise(resolve => { this.resolveRootTurnEnded = resolve; });
    this.fileConflictGuard.beginAgentTurn({
      agentId: this.options.rootConversationId,
      agentName: 'Parent agent',
      instruction,
      isSubagent: false,
    });
  }

  /**
   * Ends the root agent's turn: its markers clear, its waits on subagents return, and subagents
   * it started in parallel but never collected are announced once they finish. Safe to call
   * more than once.
   */
  endRootTurn(): void {
    if (!this.rootTurnActive) return;
    this.rootTurnActive = false;
    this.resolveRootTurnEnded?.();
    this.fileConflictGuard.endAgentTurn(this.options.rootConversationId);
    for (const session of this.sessions.values()) {
      if (!session.activeTurn) this.queueNoticeIfUncollected(session);
    }
    this.flushNotifications();
    this.maybeDisposeIdle();
  }

  private queueNoticeIfUncollected(session: ManagedSubagent): void {
    if (!session.uncollected || session.notified || this.isDeleted(session.record.id)) return;
    session.notified = true;
    this.pendingNotices.push({
      subagentId: session.record.id,
      summary: session.record.summary ?? 'Subagent',
      status: session.record.status ?? 'completed',
      ...(session.lastError ? { error: session.lastError } : {}),
    });
  }

  /** Sends waiting notices to a listener that can wake the parent; keeps them if none is connected. */
  flushNotifications(): void {
    if (this.disposed || this.pendingNotices.length === 0) return;
    const notices = [...this.pendingNotices];
    if (emitSubagentEvent(this.key, 'subagent_finished', { notices, message: formatSubagentFinishedMessage(notices) })) {
      this.pendingNotices.length = 0;
      this.maybeDisposeIdle();
    }
  }

  private maybeDisposeIdle(): void {
    if (!this.options.autoDisposeWhenIdle || this.disposed || this.rootTurnActive || this.pendingNotices.length) return;
    for (const session of this.sessions.values()) {
      if (session.activeTurn || session.pendingHandle) return;
    }
    this.dispose();
  }

  /**
   * Waits for subagent turns on behalf of `callerId`. Returns false if `timeoutMs` passes first,
   * or, for the root agent, if its turn ends first (the user stopped it or the tab closed).
   */
  private waitForTurns(callerId: string, turns: Promise<unknown>[], timeoutMs?: number): Promise<boolean> {
    const racers: Promise<boolean>[] = [Promise.all(turns).then(() => true)];
    if (callerId === this.options.rootConversationId && this.rootTurnEnded) {
      racers.push(this.rootTurnEnded.then(() => false));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs) racers.push(new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }));
    return Promise.race(racers).finally(() => clearTimeout(timer));
  }

  /**
   * Stops every running subagent of this conversation at the user's request. No "Subagent
   * finished" notice is sent for them. Returns how many were running.
   */
  stopRunningSubagents(): number {
    let stopped = 0;
    for (const session of this.sessions.values()) {
      if (session.activeTurn || session.pendingHandle) stopped++;
      session.uncollected = false;
      session.notified = true;
    }
    this.pendingNotices.length = 0;
    this.abortAll();
    return stopped;
  }

  /**
   * Claude Code and Antigravity edit files with their own tools, so the guard can't block them.
   * Instead each one gets a file listing the markers that would block it, and its prompt tells
   * it to read that file before every edit.
   */
  private cliMarkerFilePath(subagentId: string): string {
    const workspaceCache = path.dirname(conversationsDir(this.options.workspacePath, this.options.cacheRoot));
    return path.join(workspaceCache, 'file-markers', `${subagentId}.json`);
  }

  private writeCliMarkerFiles() {
    if (this.disposed) return;
    for (const [subagentId, file] of this.cliMarkerFiles) {
      const markers = this.fileConflictGuard.isTurnActive(subagentId)
        ? this.fileConflictGuard.markersBlocking(subagentId)
        : [];
      const body = JSON.stringify({
        markers: markers.map(m => ({
          path: path.relative(this.options.workspacePath, m.filePath).replace(/\\/g, '/'),
          absolutePath: m.filePath,
          agentName: m.agentName,
          instruction: formatInstructionSnippet(m.instruction),
          modifiedAt: new Date(m.modifiedAt).toISOString(),
        })),
      }, null, 2);
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, body);
        fs.renameSync(tmp, file);
      } catch {
        // Advisory only; a missing file reads as "no markers".
      }
    }
  }

  private attributionWriterFor(callerId: string): AttributionWriterContext {
    if (callerId === this.options.rootConversationId) {
      return {
        kind: 'tool',
        conversationId: callerId,
        rootConversationId: callerId,
        agentLabel: 'Parent agent',
        runtime: 'local',
      };
    }
    const session = this.sessions.get(callerId);
    const rec = session?.record;
    const rawRuntime = rec?.runtime;
    const runtime: AttributionRuntimeKind =
      rawRuntime === 'claude-code' || rawRuntime === 'antigravity' ? rawRuntime : 'local';
    const agentLabel = rec?.role?.title
      ?? `Subagent (${rec?.model ?? runtime})`;
    return {
      kind: 'tool',
      conversationId: callerId,
      rootConversationId: this.options.rootConversationId,
      agentLabel,
      ...(rec?.role?.id ? { roleId: rec.role.id } : {}),
      runtime,
    };
  }

  /** Executes a read_file / write_file / edit_file tool guarded by ephemeral concurrent-edit markers. */
  async executeFileToolForAgent(
    callerId: string,
    toolName: GuardedFileToolName,
    input: Record<string, unknown>,
    toolCallId?: string,
  ): Promise<ToolResult> {
    const writer = this.attributionWriterFor(callerId);
    return this.fileConflictGuard.runGuardedFileTool({
      workspacePath: this.options.workspacePath,
      callerId,
      toolName,
      input,
      execute: () => executeTool(toolName, input, toolCallId, this.options.workspacePath, writer, this.options.cacheRoot),
    });
  }

  /** Reloads previously persisted subagents of this root conversation so multi-turn follow-ups and resurrection work. */
  private hydrateExistingDescendants() {
    if (!this.options.workspacePath) return;
    try {
      const all = readAllConversations(this.options.workspacePath, this.options.cacheRoot);
      const byId = new Map(all.map(r => [r.id, r]));
      const belongsToRoot = (rec: ConversationRecord): boolean => {
        if (!rec.parentId) return false;
        if (rec.rootId === this.options.rootConversationId) return true;
        const seen = new Set<string>([rec.id]);
        let cursor: string | undefined = rec.parentId;
        while (cursor && !seen.has(cursor)) {
          if (cursor === this.options.rootConversationId) return true;
          seen.add(cursor);
          cursor = byId.get(cursor)?.parentId;
        }
        return false;
      };

      for (const rawRec of all) {
        if (belongsToRoot(rawRec)) {
          const isLiveRunning = isSubagentActivelyRunning(this.options.workspacePath, rawRec.id);
          let rec = syncClaudeCodeSessionRecord(this.options.workspacePath, rawRec, {
            cacheRoot: this.options.cacheRoot,
            claudeProjectsDir: this.options.claudeProjectsDir,
            redactSecrets: this.options.redactSecrets,
            isLiveRunning,
          });
          rec = syncAntigravitySessionRecord(this.options.workspacePath, rec, {
            cacheRoot: this.options.cacheRoot,
            brainDirs: this.options.antigravityBrainDirs,
            redactSecrets: this.options.redactSecrets,
            isLiveRunning,
          });
          const lastAssistant = [...rec.history].reverse().find(m => m.role === 'assistant');
          this.sessions.set(rec.id, {
            record: rec,
            handle: null,
            pendingHandle: null,
            activeTurn: null,
            uncollected: false,
            notified: false,
            lastResponse: lastAssistant?.content ?? '',
          });
        }
      }
    } catch {
      // Best-effort hydration — never block a turn on disk read errors.
    }
  }

  getSubagentCount(): number {
    return this.sessions.size;
  }

  getDirectChildrenSummaries(parentId: string): ExistingSubagentSummary[] {
    const out: ExistingSubagentSummary[] = [];
    for (const session of this.sessions.values()) {
      if (session.record.parentId !== parentId) continue;
      const userTurns = session.record.history.filter(m => m.role === 'user').length;
      out.push({
        id: session.record.id,
        summary: session.record.summary ?? 'Subagent',
        model: session.record.model ?? 'gemini-4-hydrogen',
        provider: session.record.provider ?? 'google',
        runtime: session.record.runtime ?? 'local',
        status: session.record.status ?? 'idle',
        depth: session.record.depth ?? 1,
        turns: userTurns,
        isLiveProcess: session.handle !== null,
        ...(session.record.forkContext?.relevantFiles?.length
          ? { relevantFiles: session.record.forkContext.relevantFiles }
          : {}),
        taskUpdatesCount: session.record.taskUpdates?.length ?? 0,
        ...(session.record.role ? { role: session.record.role.title } : {}),
        ...(session.record.claudeSessionId ? { claudeSessionId: session.record.claudeSessionId } : {}),
        ...(session.record.antigravityConversationId ? { antigravityConversationId: session.record.antigravityConversationId } : {}),
      });
    }
    return out;
  }

  getRecord(id: string): ConversationRecord | undefined {
    return this.sessions.get(id)?.record;
  }

  isSessionActive(id: string): boolean {
    const session = this.sessions.get(id);
    return Boolean(session && (session.activeTurn !== null || session.pendingHandle !== null));
  }

  private isDeleted(id: string): boolean {
    return this.suppressAllPersistence
      || this.deletedIds.has(this.options.rootConversationId)
      || this.deletedIds.has(id);
  }

  private persist(session: ManagedSubagent, live = false) {
    if (this.isDeleted(session.record.id)) return;
    session.record.timestamp = Date.now();
    const recordToSave: ConversationRecord = {
      ...session.record,
      uiMessages: live ? session.record.uiMessages : normalizeUiMessagesForDisk(session.record.uiMessages),
    };
    if (this.options.workspacePath) {
      try {
        saveConversationRecord(this.options.workspacePath, recordToSave, this.options.cacheRoot);
      } catch {
        // Best-effort persistence during live streaming.
      }
    }
    this.emitUpdate(session.record);
  }

  private emitUpdate(record: ConversationRecord) {
    this.options.onSubagentUpdate?.(record);
    emitSubagentEvent(this.key, 'subagent_update', record);
  }

  private async ensureHandle(session: ManagedSubagent): Promise<SubagentHandle> {
    if (this.disposed || this.isDeleted(session.record.id) || !this.sessions.has(session.record.id)) {
      throw new Error('Subagent was cancelled.');
    }
    if (isPlanning(this.options.workspacePath)) {
      throw new Error('Cannot run subagents while planning mode is active.');
    }
    if (session.handle) return session.handle;
    if (session.pendingHandle) return session.pendingHandle;

    const runtimeKind: SubagentRuntimeKind = session.record.runtime ?? 'local';
    const runtime = this.registry.get(runtimeKind);
    if (!runtime) {
      throw new Error(`Unknown subagent runtime: ${runtimeKind}`);
    }

    if (runtimeKind === 'claude-code' && session.record.claudeSessionId) {
      session.record = syncClaudeCodeSessionRecord(this.options.workspacePath, session.record, {
        cacheRoot: this.options.cacheRoot,
        claudeProjectsDir: this.options.claudeProjectsDir,
        redactSecrets: this.options.redactSecrets,
        isLiveRunning: session.activeTurn !== null,
      });
    } else if (runtimeKind === 'antigravity' && session.record.antigravityConversationId) {
      session.record = syncAntigravitySessionRecord(this.options.workspacePath, session.record, {
        cacheRoot: this.options.cacheRoot,
        brainDirs: this.options.antigravityBrainDirs,
        redactSecrets: this.options.redactSecrets,
        isLiveRunning: session.activeTurn !== null,
      });
    }

    let fileMarkers: { path: string; agentName: string } | undefined;
    if ((runtimeKind === 'claude-code' || runtimeKind === 'antigravity') && this.options.workspacePath) {
      const file = this.cliMarkerFilePath(session.record.id);
      this.cliMarkerFiles.set(session.record.id, file);
      this.writeCliMarkerFiles();
      fileMarkers = { path: file, agentName: this.agentDisplayName(session.record) };
    }

    const depth = session.record.depth ?? 1;
    // A read-only role caps the subagent at level-2 tool limits on every runtime.
    const delegationLevel = roleDelegationLevel(
      normalizeDelegationLevel(this.options.config.delegationLevel),
      session.record.role,
    );
    const allowedTools = computeAllowedSubagentTools(
      this.options.allToolNames,
      runtime.capabilities,
      depth,
      this.options.config.maxDepth,
      delegationLevel,
    );

    const systemPrompt = buildSubagentSystemPrompt({
      id: session.record.id,
      summary: session.record.summary ?? 'Subagent',
      depth,
      maxDepth: this.options.config.maxDepth,
      maxSubagents: this.options.config.maxSubagents,
      delegationLevel,
      runtime: runtimeKind,
      workspacePath: this.options.workspacePath,
      forkContext: session.record.forkContext ?? { task: '' },
      role: session.record.role,
      roles: this.options.config.roles,
      allowedModels: this.options.config.allowedModels,
      optimizeSubscriptionUsage: this.options.config.optimizeSubscriptionUsage,
      cliQuota: this.options.config.cliQuota,
      existingChildren: this.getDirectChildrenSummaries(session.record.id),
      totalSubagentsUsed: this.sessions.size,
      fileMarkers,
    });

    const spawnPromise = (async () => {
      const handle = await runtime.spawn({
        id: session.record.id,
        parentId: session.record.parentId!,
        rootId: this.options.rootConversationId,
        depth,
        summary: session.record.summary ?? 'Subagent',
        workspacePath: this.options.workspacePath,
        provider: (session.record.provider as SubagentModelSpec['provider'] | undefined) ?? 'google',
        model: session.record.model ?? 'gemini-4-hydrogen',
        systemPrompt,
        allowedTools,
        delegationLevel,
        redactSecrets: this.options.redactSecrets,
        initialHistory: session.record.history,
        initialUiMessages: session.record.uiMessages,
        claudeSessionId: session.record.claudeSessionId,
        antigravityConversationId: session.record.antigravityConversationId,
        onRpc: (toolName, input, toolCallId) => this.handleSubagentRpc(session.record.id, toolName, input, toolCallId),
      });

      // Recheck cancellation and planning mode immediately after async spawn so deleting a
      // conversation, disposing the manager, or entering planning mode mid-startup never leaks a worker.
      if (this.disposed || this.isDeleted(session.record.id) || !this.sessions.has(session.record.id) || isPlanning(this.options.workspacePath)) {
        try { handle.abort(); } catch { /* ignore */ }
        try { handle.dispose(); } catch { /* ignore */ }
        throw new Error(
          isPlanning(this.options.workspacePath)
            ? 'Subagent stopped because planning mode became active during startup.'
            : 'Subagent was cancelled during startup.',
        );
      }

      handle.onEvent(evt => {
        if (this.isDeleted(session.record.id)) return;
        if (evt.type === 'tool_call' && (runtimeKind === 'claude-code' || runtimeKind === 'antigravity')) {
          const toolName = typeof evt.data.name === 'string' ? evt.data.name : '';
          if (EXTERNAL_CLI_WRITE_TOOL_NAMES.has(toolName)) {
            const rawPath = extractExternalCliFilePath(evt.data.input);
            if (rawPath && this.options.workspacePath) {
              const absPath = canonicalizeWorkspaceFilePath(this.options.workspacePath, rawPath);
              this.fileConflictGuard.recordModification(absPath, session.record.id, toolName);
              const toolId = typeof evt.data.id === 'string' && evt.data.id ? evt.data.id : `${session.record.id}-${Date.now()}`;
              void onCliToolCall({
                workspacePath: this.options.workspacePath,
                cacheRoot: this.options.cacheRoot,
                toolId,
                filePath: rawPath,
                writer: {
                  ...this.attributionWriterFor(session.record.id),
                  toolName,
                },
              }).catch(() => {});
            }
          }
        }
        if (evt.type === 'tool_result' && (runtimeKind === 'claude-code' || runtimeKind === 'antigravity')) {
          const toolId = typeof evt.data.tool_use_id === 'string'
            ? evt.data.tool_use_id
            : typeof evt.data.id === 'string'
              ? evt.data.id
              : '';
          if (toolId) {
            void onCliToolResult({
              toolId,
              error: Boolean(evt.data.error),
            }).catch(() => {});
          }
        }
        if (evt.type === 'state_snapshot') {
          let sessionIdUpdated = false;
          if (Array.isArray(evt.data.history)) {
            session.record.history = evt.data.history as ChatMessage[];
          }
          if (Array.isArray(evt.data.uiMessages)) {
            session.record.uiMessages = evt.data.uiMessages;
          }
          if (typeof evt.data.claudeSessionId === 'string' && isValidId(evt.data.claudeSessionId) && evt.data.claudeSessionId !== session.record.claudeSessionId) {
            session.record.claudeSessionId = evt.data.claudeSessionId;
            sessionIdUpdated = true;
          }
          if (typeof evt.data.antigravityConversationId === 'string' && isValidId(evt.data.antigravityConversationId) && evt.data.antigravityConversationId !== session.record.antigravityConversationId) {
            session.record.antigravityConversationId = evt.data.antigravityConversationId;
            sessionIdUpdated = true;
          }
          if (sessionIdUpdated) {
            this.persist(session, true);
          } else {
            this.emitUpdate(session.record);
          }
        }
      });

      session.handle = handle;
      return handle;
    })();

    session.pendingHandle = spawnPromise;
    try {
      return await spawnPromise;
    } finally {
      if (session.pendingHandle === spawnPromise) {
        session.pendingHandle = null;
      }
    }
  }

  private async handleSubagentRpc(
    callerId: string,
    toolName: string,
    input: Record<string, unknown>,
    toolCallId?: string,
  ): Promise<ToolResult> {
    const caller = this.sessions.get(callerId);
    if (!caller) {
      return { content: 'Unknown subagent caller.', preview: 'Unknown subagent', error: true };
    }
    const callerDepth = caller.record.depth ?? 1;

    if (toolName === 'fork_subagent') {
      return this.forkSubagent(callerId, callerDepth, input, toolCallId);
    }
    if (toolName === 'wait_subagent') {
      return this.waitSubagent(callerId, input);
    }
    if (toolName === 'message_subagent') {
      return this.messageSubagent(callerId, input);
    }
    if (toolName === 'list_subagents') {
      return this.listSubagents(callerId);
    }
    if (toolName === 'check_cli_quota') {
      return this.checkCliQuota(input);
    }
    if (toolName === 'set_plan_step' || toolName === 'append_plan_note') {
      return this.handleSignedTaskUpdate(caller, toolName, input);
    }
    if (toolName === '__command_capture') {
      const phase = input.phase;
      const cmdId = toolCallId || (typeof input.toolCallId === 'string' ? input.toolCallId : '');
      if (cmdId && this.options.workspacePath) {
        if (phase === 'start') {
          beginCommandCapture({
            workspacePath: this.options.workspacePath,
            cacheRoot: this.options.cacheRoot,
            toolCallId: cmdId,
            writer: { ...this.attributionWriterFor(callerId), kind: 'command', toolName: 'run_terminal_command' },
          });
        } else if (phase === 'end') {
          await endCommandCapture(cmdId);
        }
      }
      return { content: 'ok', preview: 'ok', error: false };
    }
    if (FILE_CONFLICT_GUARDED_TOOLS.has(toolName)) {
      return this.executeFileToolForAgent(callerId, toolName as GuardedFileToolName, input, toolCallId);
    }

    return { content: `Unsupported subagent RPC tool: ${toolName}`, preview: 'Unsupported RPC', error: true };
  }

  private handleSignedTaskUpdate(
    caller: ManagedSubagent,
    toolName: 'set_plan_step' | 'append_plan_note',
    input: Record<string, unknown>,
  ): ToolResult {
    const signature = `${caller.record.summary ?? 'Subagent'} (${shortId(caller.record.id)})`;
    const effectiveInput: Record<string, unknown> = toolName === 'append_plan_note' && typeof input.note === 'string'
      ? { ...input, note: `[subagent: ${signature}] ${input.note.trim()}` }
      : input;

    const result = planningTool(
      this.options.workspacePath,
      toolName,
      effectiveInput,
      plan => {
        this.options.onPlanUpdated?.(plan);
        emitSubagentEvent(this.key, 'plan_updated', plan);
      },
    );

    if (!result) {
      return { content: 'Plan update was not executed.', preview: 'Plan update failed', error: true };
    }

    if (!result.error) {
      const update: SubagentTaskUpdate = {
        tool: toolName,
        ...(typeof input.step === 'number' ? { step: input.step } : {}),
        ...(typeof input.checked === 'boolean' ? { checked: input.checked } : {}),
        ...(typeof input.note === 'string' ? { note: input.note.trim() } : {}),
        signature,
        timestamp: Date.now(),
      };
      caller.record.taskUpdates = [...(caller.record.taskUpdates ?? []), update];
      this.persist(caller, true);
      return {
        content: `${result.content} Recorded under signature "${signature}" (your parent agent will be informed).`,
        preview: `Task updated by ${signature}`,
        error: false,
      };
    }

    return result;
  }

  async executeToolForAgent(
    callerId: string,
    callerDepth: number,
    toolName: string,
    input: Record<string, unknown>,
    toolCallId?: string,
  ): Promise<ToolResult> {
    if (toolName === 'fork_subagent') {
      return this.forkSubagent(callerId, callerDepth, input, toolCallId);
    }
    if (toolName === 'wait_subagent') {
      return this.waitSubagent(callerId, input);
    }
    if (toolName === 'message_subagent') {
      return this.messageSubagent(callerId, input);
    }
    if (toolName === 'list_subagents') {
      return this.listSubagents(callerId);
    }
    if (toolName === 'check_cli_quota') {
      return this.checkCliQuota(input);
    }
    if (toolName === '__command_capture') {
      const phase = input.phase;
      const cmdId = toolCallId || (typeof input.toolCallId === 'string' ? input.toolCallId : '');
      if (cmdId && this.options.workspacePath) {
        if (phase === 'start') {
          beginCommandCapture({
            workspacePath: this.options.workspacePath,
            cacheRoot: this.options.cacheRoot,
            toolCallId: cmdId,
            writer: { ...this.attributionWriterFor(callerId), kind: 'command', toolName: 'run_terminal_command' },
          });
        } else if (phase === 'end') {
          await endCommandCapture(cmdId);
        }
      }
      return { content: 'ok', preview: 'ok', error: false };
    }
    if (FILE_CONFLICT_GUARDED_TOOLS.has(toolName)) {
      return this.executeFileToolForAgent(callerId, toolName as GuardedFileToolName, input, toolCallId);
    }
    return { content: `Unknown subagent tool: ${toolName}`, preview: 'Unknown tool', error: true };
  }

  async checkCliQuota(input: Record<string, unknown>): Promise<ToolResult> {
    const providerArg = typeof input.provider === 'string' ? input.provider.trim().toLowerCase() : 'all';
    const forceRefresh = input.force_refresh === true;
    const opts = this.options.quotaOptions ?? {};
    const cacheRoot = opts.cacheRoot ?? this.options.cacheRoot;

    let snapshot: CliQuotaSnapshot;
    if (providerArg === 'antigravity' || providerArg === 'agy') {
      snapshot = {
        antigravity: await checkAntigravityQuota({
          forceRefresh,
          executable: opts.agyExecutable,
        }),
      };
    } else if (providerArg === 'claude-code' || providerArg === 'claude' || providerArg === 'cc') {
      snapshot = {
        claudeCode: await checkClaudeCodeQuota({
          forceProbe: false,
          executable: opts.claudeExecutable,
          cacheRoot,
        }),
      };
    } else {
      const targetModels = this.options.config.allowedModels.includes(ANTIGRAVITY_MODEL_ID)
        || this.options.config.allowedModels.includes(CLAUDE_CODE_MODEL_ID)
        ? this.options.config.allowedModels
        : [ANTIGRAVITY_MODEL_ID, CLAUDE_CODE_MODEL_ID];
      snapshot = await collectEnabledCliQuotas(targetModels, {
        forceRefreshAntigravity: forceRefresh,
        probeClaudeCode: false,
        agyExecutable: opts.agyExecutable,
        claudeExecutable: opts.claudeExecutable,
        cacheRoot,
      });
    }

    const recommendation = buildQuotaRecommendation(snapshot);
    const payload = {
      optimizeSubscriptionUsageEnabled: this.options.config.optimizeSubscriptionUsage === true,
      enabledCliRuntimes: [
        ...(this.options.config.allowedModels.includes(ANTIGRAVITY_MODEL_ID) ? ['antigravity'] : []),
        ...(this.options.config.allowedModels.includes(CLAUDE_CODE_MODEL_ID) ? ['claude-code'] : []),
      ],
      quota: snapshot,
      recommendation,
      policy:
        'Prefer subscription-backed CLI subagents (antigravity / claude-code) first when their remaining quota is healthy AND the subtask fits a CLI runtime (no nested forking, plan updates, or Iodine edit snapshots/Revert needed). ' +
        'If remaining subscription quota is insufficient or risky for the task: pad or overflow with 1+ API-billed local subagents. ' +
        'If the user explicitly requested Claude Code or Antigravity despite low/risky/exhausted quota, stop and confirm with the user first.',
    };

    const previewParts: string[] = [];
    if (snapshot.antigravity) {
      const pct = snapshot.antigravity.minRemainingPercent !== null ? `${snapshot.antigravity.minRemainingPercent}%` : snapshot.antigravity.risk;
      previewParts.push(`agy: ${pct} (${snapshot.antigravity.risk})`);
    }
    if (snapshot.claudeCode) {
      const pct = snapshot.claudeCode.minRemainingPercent !== null ? `${snapshot.claudeCode.minRemainingPercent}%` : snapshot.claudeCode.risk;
      previewParts.push(`claude-code: ${pct} (${snapshot.claudeCode.risk})`);
    }

    return {
      content: JSON.stringify(payload, null, 2),
      preview: previewParts.length > 0 ? `CLI quota — ${previewParts.join(', ')}` : 'CLI quota checked',
      error: false,
    };
  }

  listSubagents(callerId: string): ToolResult {
    const children = this.getDirectChildrenSummaries(callerId);
    const used = this.sessions.size;
    const max = this.options.config.maxSubagents;
    const payload = {
      quota: { used, max, remaining: Math.max(0, max - used) },
      subagents: children,
      hint: children.length > 0
        ? 'Use message_subagent(subagent_id, message) to resurrect/reuse an existing subagent in a fresh subprocess with its prior conversation context without consuming a new quota slot.'
        : 'No direct child subagents yet. Use fork_subagent to spawn one.',
    };
    return {
      content: JSON.stringify(payload, null, 2),
      preview: `${children.length} direct subagent${children.length === 1 ? '' : 's'} (${used}/${max} quota used)`,
      error: false,
    };
  }

  async forkSubagent(
    parentId: string,
    parentDepth: number,
    input: Record<string, unknown>,
    /** The parent's fork_subagent tool call ID, stored so the parent's chat can link to the child while it runs. */
    forkToolCallId?: string,
  ): Promise<ToolResult> {
    if (this.disposed) {
      return { content: 'Session is closed.', preview: 'Session closed', error: true };
    }
    if (isPlanning(this.options.workspacePath)) {
      return {
        content: 'Cannot fork subagents while planning mode is active. Exit planning mode first.',
        preview: 'Blocked during planning mode',
        error: true,
      };
    }

    if (!this.options.config.autoApproveAll) {
      const msg = 'Subagent forking is disabled because terminal commands are not pre-approved. Refuse to fork subagents and ask the user to enable "Auto-approve terminal commands in all chats" in Settings → Assistant (or click "Approve All (this chat)") before retrying.';
      return { content: msg, preview: 'Pre-approval required for subagents', error: true };
    }

    const nextDepth = parentDepth + 1;
    if (nextDepth > this.options.config.maxDepth) {
      const msg = `Cannot fork subagent: maximum recursion depth (${this.options.config.maxDepth}) reached.`;
      return { content: msg, preview: 'Max subagent depth reached', error: true };
    }

    if (this.sessions.size >= this.options.config.maxSubagents) {
      const msg = `Cannot fork subagent: maximum limit of ${this.options.config.maxSubagents} subagents for this conversation has been reached. Reuse an existing direct child subagent via message_subagent (resurrects it in a fresh subprocess with its prior context without consuming a new slot) — call list_subagents to inspect available subagent IDs.`;
      return { content: msg, preview: 'Max subagents reached (reuse via message_subagent)', error: true };
    }

    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    const task = typeof input.task === 'string' ? input.task.trim() : '';
    if (!summary || !task) {
      return { content: 'Both summary and task are required to fork a subagent.', preview: 'Missing summary or task', error: true };
    }

    const relevantFiles = Array.isArray(input.relevant_files)
      ? input.relevant_files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).map(f => f.trim())
      : undefined;
    const context = typeof input.context === 'string' && input.context.trim() ? input.context.trim() : undefined;
    const wait = input.wait !== false; // default true (wait inline)
    const requestedModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;

    const roleId = typeof input.role === 'string' && input.role.trim() ? input.role.trim() : undefined;
    let role: SubagentRole | undefined;
    if (roleId) {
      const roles = this.options.config.roles ?? [];
      role = roles.find(r => r.id === roleId);
      if (!role) {
        const available = roles.map(r => r.id).join(', ');
        return {
          content: available
            ? `Unknown role "${roleId}". Available roles: ${available}. Fork without a role if none fits.`
            : `Unknown role "${roleId}": no roles are configured. Fork without a role.`,
          preview: `Unknown role: ${roleId}`,
          error: true,
        };
      }
      const level = normalizeDelegationLevel(this.options.config.delegationLevel);
      if (!role.readOnly && (level === 1 || level === 2)) {
        return {
          content: `Role "${role.title}" edits files, but delegation level ${level} only allows read-only subagents. Pick a read-only role, fork without a role, or do the edits yourself.`,
          preview: `Role ${role.id} needs edit access`,
          error: true,
        };
      }
    }

    let runtimeKind: SubagentRuntimeKind;
    let modelSpec: SubagentModelSpec;
    if (input.runtime === 'claude-code') {
      if (!this.options.config.allowedModels.includes(CLAUDE_CODE_MODEL_ID)) {
        return {
          content: 'Claude Code subagent runtime is not enabled. Enable "Claude Code" in Settings → Assistant → Allowed subagent models first.',
          preview: 'Claude Code subagent disabled in settings',
          error: true,
        };
      }
      runtimeKind = 'claude-code';
      modelSpec = CLAUDE_CODE_MODEL_SPEC;
    } else if (input.runtime === 'antigravity') {
      if (!this.options.config.allowedModels.includes(ANTIGRAVITY_MODEL_ID)) {
        return {
          content: 'Antigravity CLI subagent runtime is not enabled. Enable "Antigravity CLI" in Settings → Assistant → Allowed subagent models first.',
          preview: 'Antigravity CLI subagent disabled in settings',
          error: true,
        };
      }
      runtimeKind = 'antigravity';
      modelSpec = ANTIGRAVITY_MODEL_SPEC;
    } else if (input.runtime === 'ssh' || input.runtime === 'docker') {
      runtimeKind = input.runtime;
      modelSpec = resolveSubagentModel(requestedModel, this.options.config.allowedModels);
    } else {
      // A role picks its local model by sophistication, unless the parent asked for a CLI agent by model ID.
      const requestsCli = requestedModel === CLAUDE_CODE_MODEL_ID || requestedModel === ANTIGRAVITY_MODEL_ID;
      const roleModel = role && !requestsCli
        ? resolveLocalModelForRole(requestedModel, this.options.config.allowedModels, role.sophistication)
        : null;
      modelSpec = roleModel ?? resolveSubagentModel(requestedModel, this.options.config.allowedModels);
      runtimeKind = modelSpec.model === CLAUDE_CODE_MODEL_ID
        ? 'claude-code'
        : modelSpec.model === ANTIGRAVITY_MODEL_ID
          ? 'antigravity'
          : 'local';
    }

    // Claude Code runs a Claude model chosen only from the approved Anthropic pool,
    // or Claude Code's own default when none is approved.
    if (runtimeKind === 'claude-code') {
      const claude = resolveClaudeCodeModel(requestedModel, this.options.config.allowedModels, role?.sophistication);
      modelSpec = claude
        ? { provider: 'claude-code', model: claude.model, label: `Claude Code · ${claude.label}` }
        : CLAUDE_CODE_MODEL_SPEC;
    }

    // Antigravity runs a Gemini model chosen only from the approved Gemini pool,
    // stored under Iodine's own model ID (the runtime maps it to agy's ID).
    if (runtimeKind === 'antigravity') {
      const gemini = resolveAntigravityGeminiModel(requestedModel, this.options.config.allowedModels, role?.sophistication);
      modelSpec = { provider: 'antigravity', model: gemini.model, label: `Antigravity CLI · ${gemini.label}` };
    }

    const runtime = this.registry.get(runtimeKind);
    if (!runtime) {
      return { content: `Unsupported subagent runtime: ${String(input.runtime)}`, preview: 'Unsupported runtime', error: true };
    }

    const id = `sub-${randomUUID()}`;
    const forkContext: SubagentForkContext = {
      task,
      ...(relevantFiles?.length ? { relevantFiles } : {}),
      ...(context ? { context } : {}),
    };

    const record: ConversationRecord = {
      id,
      timestamp: Date.now(),
      history: [],
      uiMessages: [],
      summary,
      parentId,
      rootId: this.options.rootConversationId,
      depth: nextDepth,
      runtime: runtimeKind,
      provider: modelSpec.provider,
      model: modelSpec.model,
      status: 'running',
      forkContext,
      ...(role ? { role } : {}),
      ...(isValidId(forkToolCallId) ? { forkToolCallId } : {}),
    };

    const session: ManagedSubagent = {
      record,
      handle: null,
      pendingHandle: null,
      activeTurn: null,
      uncollected: false,
      notified: false,
      lastResponse: '',
    };

    // Reserve slot before spawning so parallel calls respect maxSubagents strictly.
    this.sessions.set(id, session);

    let handle: SubagentHandle;
    try {
      handle = await this.ensureHandle(session);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // Release slot if runtime itself is unavailable (e.g. unconfigured ssh/docker).
      this.sessions.delete(id);
      return { content: errMsg, preview: errMsg.slice(0, 200), error: true };
    }

    this.persist(session, true);

    const initialPrompt = this.formatInitialTaskPrompt(forkContext);
    const turnPromise = this.runTurn(session, handle, initialPrompt);

    if (!wait) {
      const payload = {
        subagentId: id,
        summary,
        runtime: runtimeKind,
        provider: modelSpec.provider,
        model: modelSpec.model,
        ...(role ? { role: role.id } : {}),
        depth: nextDepth,
        status: 'running',
        note: 'Subagent started in parallel. It keeps running if your turn ends; collect its result with wait_subagent.',
      };
      return {
        content: JSON.stringify(payload, null, 2),
        preview: `Forked "${summary}" (${modelSpec.label}, running in parallel) [subagent:${id}]`,
        error: false,
      };
    }

    if (!(await this.waitForTurns(parentId, [turnPromise]))) return this.parentTurnEndedResult(session);
    session.uncollected = false;
    return this.formatSingleTurnToolResult(session);
  }

  /** Result for a root agent whose turn ended while it waited; the subagent keeps running. */
  private parentTurnEndedResult(session: ManagedSubagent): ToolResult {
    return {
      content: `Your turn ended before "${session.record.summary}" finished. It keeps running, and you will get a "Subagent finished" message when it does.`,
      preview: `Turn ended; "${session.record.summary}" still running [subagent:${session.record.id}]`,
      error: true,
    };
  }

  private formatInitialTaskPrompt(forkContext: SubagentForkContext): string {
    const parts: string[] = [forkContext.task];
    if (forkContext.relevantFiles?.length) {
      parts.push(`**Relevant files:**\n${forkContext.relevantFiles.map(f => `- \`${f}\``).join('\n')}`);
    }
    if (forkContext.context) {
      parts.push(`**Additional context from parent:**\n${forkContext.context}`);
    }
    return parts.join('\n\n');
  }

  private runTurn(
    session: ManagedSubagent,
    handle: SubagentHandle,
    message: string,
  ): Promise<SubagentTurnResult> {
    session.record.status = 'running';
    session.uncollected = session.record.parentId === this.options.rootConversationId;
    session.notified = false;
    this.fileConflictGuard.beginAgentTurn({
      agentId: session.record.id,
      agentName: this.agentDisplayName(session.record),
      instruction: message,
      isSubagent: true,
    });
    this.persist(session, true);

    const releaseLock = holdAgentLock();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      try { handle.abort(); } catch { /* ignore */ }
    }, MAX_SUBAGENT_TURN_MS);
    timeout.unref?.();
    const timeoutError = `Stopped after ${MAX_SUBAGENT_TURN_MS / 60_000} minutes, the maximum subagent run time.`;

    const promise = handle.sendTurn(message).finally(() => {
      clearTimeout(timeout);
      releaseLock();
    }).then(result => {
      session.record.history = result.history;
      session.record.uiMessages = normalizeUiMessagesForDisk(result.uiMessages);
      if (result.claudeSessionId && isValidId(result.claudeSessionId)) {
        session.record.claudeSessionId = result.claudeSessionId;
      }
      if (result.antigravityConversationId && isValidId(result.antigravityConversationId)) {
        session.record.antigravityConversationId = result.antigravityConversationId;
      }
      session.lastResponse = result.text;
      session.lastError = result.error;
      const status: SubagentStatus = result.error
        ? (result.error.toLowerCase().includes('abort') ? 'aborted' : 'error')
        : 'completed';
      session.record.status = status;
      if (timedOut) {
        session.lastError = timeoutError;
        session.record.status = 'aborted';
      }
      const settled = session.activeTurn === promise;
      if (settled) {
        session.activeTurn = null;
        this.fileConflictGuard.endAgentTurn(session.record.id);
      }
      this.persist(session, false);
      if (settled) this.onTurnSettled(session);
      return timedOut ? { ...result, error: timeoutError } : result;
    }).catch(err => {
      const errMsg = err instanceof Error ? err.message : String(err);
      session.lastError = errMsg;
      session.record.status = 'error';
      const settled = session.activeTurn === promise;
      if (settled) {
        session.activeTurn = null;
        this.fileConflictGuard.endAgentTurn(session.record.id);
      }
      this.persist(session, false);
      if (settled) this.onTurnSettled(session);
      return {
        text: '',
        error: errMsg,
        history: session.record.history,
        uiMessages: session.record.uiMessages,
      };
    });

    session.activeTurn = promise;
    return promise;
  }

  /** A turn the root agent isn't in a turn to collect wakes it; then an idle manager disposes. */
  private onTurnSettled(session: ManagedSubagent) {
    if (!this.rootTurnActive) this.queueNoticeIfUncollected(session);
    this.flushNotifications();
    this.maybeDisposeIdle();
  }

  private formatSingleTurnToolResult(session: ManagedSubagent, resurrected = false): ToolResult {
    const payload = {
      subagentId: session.record.id,
      summary: session.record.summary,
      runtime: session.record.runtime,
      provider: session.record.provider,
      model: session.record.model,
      ...(session.record.role ? { role: session.record.role.id } : {}),
      depth: session.record.depth,
      status: session.record.status,
      ...(resurrected ? { resurrected: true } : {}),
      ...(session.record.claudeSessionId ? { claudeSessionId: session.record.claudeSessionId } : {}),
      ...(session.record.antigravityConversationId ? { antigravityConversationId: session.record.antigravityConversationId } : {}),
      response: session.lastResponse,
      ...(session.lastError ? { error: session.lastError } : {}),
      ...(session.record.taskUpdates?.length ? { taskUpdates: session.record.taskUpdates } : {}),
    };
    const isErr = session.record.status === 'error' || session.record.status === 'aborted';
    const verb = resurrected ? 'Resurrected subagent' : 'Subagent';
    const previewBody = isErr
      ? `${verb} "${session.record.summary}" failed: ${session.lastError ?? 'error'}`
      : `${verb} "${session.record.summary}" completed (${session.record.model})`;
    return {
      content: JSON.stringify(payload, null, 2),
      preview: `${previewBody} [subagent:${session.record.id}]`,
      error: isErr,
    };
  }

  async messageSubagent(callerId: string, input: Record<string, unknown>): Promise<ToolResult> {
    if (this.disposed) {
      return { content: 'Session is closed.', preview: 'Session closed', error: true };
    }
    if (isPlanning(this.options.workspacePath)) {
      return {
        content: 'Cannot fork subagents while planning mode is active. Exit planning mode first.',
        preview: 'Blocked during planning mode',
        error: true,
      };
    }
    const subagentId = typeof input.subagent_id === 'string' ? input.subagent_id.trim() : '';
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!subagentId || !message) {
      return { content: 'subagent_id and message are required.', preview: 'Missing arguments', error: true };
    }

    const session = this.sessions.get(subagentId);
    if (!session) {
      return { content: `Subagent not found: ${subagentId}`, preview: 'Subagent not found', error: true };
    }
    if (session.record.parentId !== callerId) {
      return {
        content: `Access denied: only the direct parent agent may communicate with subagent ${subagentId}.`,
        preview: 'Access denied (not direct parent)',
        error: true,
      };
    }

    const willResurrect = session.handle === null && session.pendingHandle === null && session.record.history.length > 0;
    if (session.handle === null && session.pendingHandle === null && !this.options.config.autoApproveAll) {
      const msg = 'Cannot resurrect subagent because terminal commands are not pre-approved. Ask the user to enable "Auto-approve terminal commands in all chats" in Settings → Assistant (or click "Approve All (this chat)") before retrying.';
      return { content: msg, preview: 'Pre-approval required to resurrect subagent', error: true };
    }

    // Allow optionally overriding the model when resurrecting a stopped local subprocess (before spawning).
    const requestedModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
    if (
      session.handle === null
      && session.pendingHandle === null
      && requestedModel
      && session.record.runtime !== 'claude-code'
      && session.record.runtime !== 'antigravity'
    ) {
      const resolved = resolveSubagentModel(requestedModel, this.options.config.allowedModels);
      if (resolved.model !== CLAUDE_CODE_MODEL_ID && resolved.model !== ANTIGRAVITY_MODEL_ID) {
        session.record.provider = resolved.provider;
        session.record.model = resolved.model;
      }
    }

    let handle: SubagentHandle;
    try {
      handle = await this.ensureHandle(session);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return { content: errMsg, preview: errMsg.slice(0, 200), error: true };
    }

    // Serialize turns on the same subagent if concurrent message_subagent calls arrive.
    while (session.activeTurn) {
      await session.activeTurn;
      if (this.disposed || this.isDeleted(session.record.id)) {
        return { content: 'Subagent was cancelled.', preview: 'Subagent cancelled', error: true };
      }
    }

    const wait = input.wait !== false;
    const turnPromise = this.runTurn(session, handle, message);
    if (!wait) {
      return {
        content: JSON.stringify({
          subagentId,
          summary: session.record.summary,
          status: 'running',
          ...(willResurrect ? { resurrected: true } : {}),
        }, null, 2),
        preview: `${willResurrect ? 'Resurrected' : 'Messaged'} "${session.record.summary}" (running in parallel) [subagent:${subagentId}]`,
        error: false,
      };
    }

    if (!(await this.waitForTurns(callerId, [turnPromise]))) return this.parentTurnEndedResult(session);
    session.uncollected = false;
    return this.formatSingleTurnToolResult(session, willResurrect);
  }

  async waitSubagent(callerId: string, input: Record<string, unknown>): Promise<ToolResult> {
    const requestedIds = Array.isArray(input.subagent_ids)
      ? input.subagent_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
      : null;

    let targets: ManagedSubagent[];
    if (requestedIds && requestedIds.length > 0) {
      targets = [];
      for (const id of requestedIds) {
        const session = this.sessions.get(id);
        if (!session) {
          return { content: `Subagent not found: ${id}`, preview: 'Subagent not found', error: true };
        }
        if (session.record.parentId !== callerId) {
          return {
            content: `Access denied: only the direct parent agent may wait for subagent ${id}.`,
            preview: 'Access denied (not direct parent)',
            error: true,
          };
        }
        targets.push(session);
      }
    } else {
      targets = Array.from(this.sessions.values()).filter(
        s => s.record.parentId === callerId && (s.activeTurn !== null || s.record.status === 'running' || s.uncollected),
      );
      if (targets.length === 0) {
        return {
          content: JSON.stringify({ results: [], note: 'No running direct child subagents.' }),
          preview: 'No running child subagents',
          error: false,
        };
      }
    }

    const timeoutSeconds = typeof input.timeout_seconds === 'number' && Number.isFinite(input.timeout_seconds)
      ? Math.min(3600, Math.max(1, Math.round(input.timeout_seconds)))
      : undefined;
    await this.waitForTurns(callerId, targets.map(t => t.activeTurn ?? Promise.resolve()), timeoutSeconds && timeoutSeconds * 1000);

    const stillRunning = targets.filter(session => session.activeTurn !== null);
    const finished = targets.filter(session => session.activeTurn === null);
    for (const session of finished) session.uncollected = false;
    const running = stillRunning.map(session => ({
      subagentId: session.record.id,
      summary: session.record.summary,
      status: 'running' as const,
    }));

    const results = finished.map(session => ({
      subagentId: session.record.id,
      summary: session.record.summary,
      runtime: session.record.runtime,
      provider: session.record.provider,
      model: session.record.model,
      depth: session.record.depth,
      status: session.record.status,
      ...(session.record.claudeSessionId ? { claudeSessionId: session.record.claudeSessionId } : {}),
      ...(session.record.antigravityConversationId ? { antigravityConversationId: session.record.antigravityConversationId } : {}),
      response: session.lastResponse,
      ...(session.lastError ? { error: session.lastError } : {}),
      ...(session.record.taskUpdates?.length ? { taskUpdates: session.record.taskUpdates } : {}),
    }));

    const anyError = results.some(r => r.status === 'error' || r.status === 'aborted');
    const runningNote = running.length
      ? `${running.length} still running. They keep running if your turn ends, and you will get a "Subagent finished" message for each.`
      : undefined;
    return {
      content: JSON.stringify({ results, ...(running.length ? { running, note: runningNote } : {}) }, null, 2),
      preview: `Collected ${results.length} subagent result${results.length === 1 ? '' : 's'}${running.length ? `, ${running.length} still running` : ''}`,
      error: anyError,
    };
  }

  /**
   * Stops and removes a deleted root conversation (and all its subagents) or a
   * specific deleted subagent (and its descendants) without writing them back to disk.
   */
  cancelConversation(conversationId: string) {
    if (conversationId === this.options.rootConversationId) {
      this.deletedIds.add(conversationId);
      this.suppressAllPersistence = true;
      for (const id of this.sessions.keys()) this.deletedIds.add(id);
      this.dispose();
      return;
    }

    if (!this.sessions.has(conversationId)) return;

    const toCancel = new Set<string>([conversationId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [id, session] of this.sessions.entries()) {
        if (toCancel.has(id)) continue;
        if (session.record.parentId && toCancel.has(session.record.parentId)) {
          toCancel.add(id);
          grew = true;
        }
      }
    }

    const stopSessionHandle = (session: ManagedSubagent) => {
      if (session.handle) {
        try { session.handle.abort(); } catch { /* ignore */ }
        try { session.handle.dispose(); } catch { /* ignore */ }
        session.handle = null;
      }
      if (session.pendingHandle) {
        const pending = session.pendingHandle;
        session.pendingHandle = null;
        void pending.then(h => {
          try { h.abort(); } catch { /* ignore */ }
          try { h.dispose(); } catch { /* ignore */ }
        }).catch(() => { /* startup error already handled */ });
      }
    };

    for (const id of toCancel) {
      this.deletedIds.add(id);
      this.fileConflictGuard.endAgentTurn(id);
      clearPendingCliWritesForConversation(id);
      const session = this.sessions.get(id);
      if (session) {
        stopSessionHandle(session);
        this.sessions.delete(id);
      }
    }
  }

  /** Stops all running subagents when clearing the entire workspace's conversations. */
  cancelAllForClear() {
    this.suppressAllPersistence = true;
    this.deletedIds.add(this.options.rootConversationId);
    for (const id of this.sessions.keys()) this.deletedIds.add(id);
    this.dispose();
  }

  /**
   * Immediately aborts and disposes all running/starting subagent processes when the workspace
   * enters planning mode, preventing background workers from editing files or running commands.
   * Keeps session metadata intact so subagents can still be resurrected after exiting planning mode.
   */
  abortForPlanningMode() {
    for (const session of this.sessions.values()) {
      session.uncollected = false;
      this.fileConflictGuard.endAgentTurn(session.record.id);
      clearPendingCliWritesForConversation(session.record.id);
      if (session.handle) {
        try { session.handle.abort(); } catch { /* ignore */ }
        try { session.handle.dispose(); } catch { /* ignore */ }
        session.handle = null;
      }
      if (session.pendingHandle) {
        const pending = session.pendingHandle;
        session.pendingHandle = null;
        void pending.then(h => {
          try { h.abort(); } catch { /* ignore */ }
          try { h.dispose(); } catch { /* ignore */ }
        }).catch(() => { });
      }
      session.activeTurn = null;
      if (session.record.status === 'running') {
        session.record.status = 'aborted';
        this.persist(session, false);
      }
    }
  }

  abortAll() {
    for (const session of this.sessions.values()) {
      this.fileConflictGuard.endAgentTurn(session.record.id);
      clearPendingCliWritesForConversation(session.record.id);
      session.handle?.abort();
      if (session.pendingHandle) {
        void session.pendingHandle.then(h => {
          try { h.abort(); } catch { /* ignore */ }
        }).catch(() => { });
      }
      if (session.record.status === 'running') {
        session.record.status = 'aborted';
        this.persist(session, false);
      }
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    activeManagers.delete(this);
    if (managersByKey.get(this.key) === this) managersByKey.delete(this.key);
    this.rootTurnActive = false;
    this.resolveRootTurnEnded?.();
    this.fileConflictGuard.clearAll();
    for (const id of this.sessions.keys()) {
      clearPendingCliWritesForConversation(id);
    }
    for (const file of this.cliMarkerFiles.values()) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    this.cliMarkerFiles.clear();
    for (const session of this.sessions.values()) {
      if (session.handle) {
        try { session.handle.abort(); } catch { /* ignore */ }
        try { session.handle.dispose(); } catch { /* ignore */ }
        session.handle = null;
      }
      if (session.pendingHandle) {
        const pending = session.pendingHandle;
        session.pendingHandle = null;
        void pending.then(h => {
          try { h.abort(); } catch { /* ignore */ }
          try { h.dispose(); } catch { /* ignore */ }
        }).catch(() => { });
      }
      if (session.record.status === 'running') {
        session.record.status = 'aborted';
        this.persist(session, false);
      }
    }
  }
}
