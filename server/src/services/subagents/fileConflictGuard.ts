import path from 'path';
import type { ToolResult } from '../fileTools';
import { isPlanning, planPath } from '../planning';

export const FILE_CONFLICT_GUARDED_TOOLS = new Set<string>(['read_file', 'write_file', 'edit_file']);
export const FILE_CONFLICT_WRITE_TOOLS = new Set<string>(['write_file', 'edit_file']);

export type GuardedFileToolName = 'read_file' | 'write_file' | 'edit_file';

/**
 * Whether a parent-agent file call goes through the guard. Planning mode and the plan file are
 * left to `planningTool`, which runs after the intercept and enforces plan access rules.
 */
export function shouldGuardParentFileCall(root: string | null, name: string, input: Record<string, unknown>): boolean {
  if (!root || !FILE_CONFLICT_GUARDED_TOOLS.has(name) || isPlanning(root)) return false;
  return typeof input.path !== 'string' || path.resolve(root, input.path) !== planPath(root);
}

export interface ActiveAgentTurn {
  agentId: string;
  agentName: string;
  instruction: string;
  isSubagent: boolean;
}

interface TrackedTurn extends ActiveAgentTurn {
  /** Guard clock value when this turn began. */
  startedAt: number;
}

export interface FileModificationMarker {
  /** Canonical absolute path to the modified file. */
  filePath: string;
  /** Unique ID of the agent that last modified this file. */
  agentId: string;
  /** Exact display name of the agent that must be passed in `acknowledge_modified_by`. */
  agentName: string;
  /** Instruction/task that the modifying agent is currently executing. */
  instruction: string;
  /** Tool that made the modification (e.g. 'edit_file', 'write_file'). */
  toolName: string;
  /** Epoch ms when the modification occurred. */
  modifiedAt: number;
  /** Monotonic revision counter for this file path. */
  revision: number;
  /** Guard clock value when the modification was recorded. */
  sequence: number;
  /** False when the parent agent made the modification. */
  bySubagent: boolean;
}

const MAX_INSTRUCTION_SNIPPET = 400;

export function formatInstructionSnippet(instruction: string): string {
  const collapsed = instruction.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '(no instruction provided)';
  return collapsed.length <= MAX_INSTRUCTION_SNIPPET
    ? collapsed
    : `${collapsed.slice(0, MAX_INSTRUCTION_SNIPPET)}…`;
}

export function canonicalizeWorkspaceFilePath(workspacePath: string, inputPath: string): string {
  return path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(workspacePath, inputPath);
}

/**
 * Coordinates ephemeral in-flight file modification markers across concurrent agents
 * (parent + parallel subagents) to prevent silent read/write race conditions.
 *
 * Lifecycle:
 * - When an active agent succeeds in `write_file` or `edit_file`, an ephemeral marker
 *   is recorded on that canonical file path storing the modifying agent's name and instruction.
 * - While that modifying agent is still mid-turn (has not completed its response), any OTHER
 *   agent attempting `read_file`, `write_file`, or `edit_file` on the same file is blocked
 *   unless it passes `acknowledge_modified_by` matching the LAST modifying agent's exact name.
 * - If a third agent modifies the file between a failed attempt and the acknowledged retry,
 *   the marker now names the third agent, so the stale acknowledgement fails again and forces
 *   acknowledging the latest modifier.
 * - When an agent completes (or aborts/fails) its turn, all ephemeral markers owned by that
 *   agent are removed automatically.
 * - The parent agent's turn lasts the whole request, so its markers only block agents whose
 *   turn was already running when the parent made the edit. A subagent forked or messaged
 *   after the edit was started by the parent and already sees the edited file.
 */
export class FileConflictGuard {
  private readonly activeTurns = new Map<string, TrackedTurn>();
  private readonly markers = new Map<string, FileModificationMarker>();
  private readonly fileLocks = new Map<string, Promise<void>>();
  private readonly revisions = new Map<string, number>();
  /** Orders turn starts against modifications; a counter avoids same-millisecond ties. */
  private clock = 0;

  /** `onChange` runs after any turn or marker change, e.g. to refresh marker files for CLI subagents. */
  constructor(private readonly onChange?: () => void) {}

  beginAgentTurn(turn: ActiveAgentTurn): void {
    this.activeTurns.set(turn.agentId, {
      ...turn,
      agentName: turn.agentName.trim() || turn.agentId,
      instruction: turn.instruction.trim(),
      startedAt: ++this.clock,
    });
    this.onChange?.();
  }

  endAgentTurn(agentId: string): void {
    this.activeTurns.delete(agentId);
    for (const [filePath, marker] of this.markers.entries()) {
      if (marker.agentId === agentId) {
        this.markers.delete(filePath);
      }
    }
    this.onChange?.();
  }

  clearAll(): void {
    this.activeTurns.clear();
    this.markers.clear();
    this.onChange?.();
  }

  isTurnActive(agentId: string): boolean {
    return this.activeTurns.has(agentId);
  }

  /** Markers that would block `agentId`, i.e. what its next guarded call would be refused for. */
  markersBlocking(agentId: string): FileModificationMarker[] {
    return [...this.markers.values()].filter(marker =>
      marker.agentId !== agentId
      && this.activeTurns.has(marker.agentId)
      && this.blocksCaller(marker, agentId));
  }

  getMarker(filePath: string): FileModificationMarker | undefined {
    const marker = this.markers.get(filePath);
    if (!marker) return undefined;
    if (!this.activeTurns.has(marker.agentId)) {
      this.markers.delete(filePath);
      return undefined;
    }
    return marker;
  }

  /**
   * Records a modification marker directly (e.g. when observing a live write/edit tool event
   * emitted by an external CLI subagent like Claude Code or Antigravity).
   */
  recordModification(filePath: string, agentId: string, toolName: string): FileModificationMarker | undefined {
    const turn = this.activeTurns.get(agentId);
    if (!turn) return undefined;
    const revision = (this.revisions.get(filePath) ?? 0) + 1;
    this.revisions.set(filePath, revision);
    const marker: FileModificationMarker = {
      filePath,
      agentId: turn.agentId,
      agentName: turn.agentName,
      instruction: turn.instruction,
      toolName,
      modifiedAt: Date.now(),
      revision,
      sequence: ++this.clock,
      bySubagent: turn.isSubagent,
    };
    this.markers.set(filePath, marker);
    this.onChange?.();
    return marker;
  }

  /**
   * A subagent's marker blocks every other agent. The parent's marker blocks only agents whose
   * turn began before the edit; one that began after was started by the parent post-edit.
   */
  private blocksCaller(marker: FileModificationMarker, callerId: string): boolean {
    if (marker.bySubagent) return true;
    const callerTurn = this.activeTurns.get(callerId);
    return !callerTurn || callerTurn.startedAt < marker.sequence;
  }

  /** Serializes concurrent operations targeting the same canonical file path. */
  private async withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileLocks.get(filePath) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.fileLocks.set(filePath, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.fileLocks.get(filePath) === tail) {
        this.fileLocks.delete(filePath);
      }
    }
  }

  async runGuardedFileTool(params: {
    workspacePath: string;
    callerId: string;
    toolName: GuardedFileToolName;
    input: Record<string, unknown>;
    execute: () => Promise<ToolResult>;
  }): Promise<ToolResult> {
    const rawPath = typeof params.input.path === 'string' ? params.input.path.trim() : '';
    if (!rawPath) {
      return params.execute();
    }

    const canonicalPath = canonicalizeWorkspaceFilePath(params.workspacePath, rawPath);
    const relPath = path.relative(params.workspacePath, canonicalPath).replace(/\\/g, '/') || rawPath;

    return this.withFileLock(canonicalPath, async () => {
      const marker = this.getMarker(canonicalPath);
      if (marker && marker.agentId !== params.callerId && this.blocksCaller(marker, params.callerId)) {
        const ack = typeof params.input.acknowledge_modified_by === 'string'
          ? params.input.acknowledge_modified_by.trim()
          : '';

        if (ack !== marker.agentName) {
          const staleNote = ack
            ? `Your acknowledgement "${ack}" is outdated because "${marker.agentName}" modified "${relPath}" more recently.`
            : `"${relPath}" was recently modified by another active agent that is still mid-turn.`;

          const content = [
            `Concurrent file conflict on "${relPath}": ${staleNote}`,
            `Last modifying agent: "${marker.agentName}"`,
            `Agent instruction: ${formatInstructionSnippet(marker.instruction)}`,
            `To proceed anyway, retry ${params.toolName} with acknowledge_modified_by set to "${marker.agentName}".`,
          ].join('\n');

          return {
            content,
            preview: `Blocked (${params.toolName}): "${relPath}" modified by ${marker.agentName}`,
            error: true,
          };
        }
      }

      const result = await params.execute();
      if (!result.error && FILE_CONFLICT_WRITE_TOOLS.has(params.toolName)) {
        this.recordModification(canonicalPath, params.callerId, params.toolName);
      }
      return result;
    });
  }
}

