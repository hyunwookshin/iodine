import path from 'path';
import type { ToolResult } from '../fileTools';

export const FILE_CONFLICT_GUARDED_TOOLS = new Set<string>(['read_file', 'write_file', 'edit_file']);
export const FILE_CONFLICT_WRITE_TOOLS = new Set<string>(['write_file', 'edit_file']);

export type GuardedFileToolName = 'read_file' | 'write_file' | 'edit_file';

export interface ActiveAgentTurn {
  agentId: string;
  agentName: string;
  instruction: string;
  isSubagent: boolean;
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
}

const MAX_INSTRUCTION_SNIPPET = 400;

function formatInstructionSnippet(instruction: string): string {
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
 */
export class FileConflictGuard {
  private readonly activeTurns = new Map<string, ActiveAgentTurn>();
  private readonly markers = new Map<string, FileModificationMarker>();
  private readonly fileLocks = new Map<string, Promise<void>>();
  private readonly revisions = new Map<string, number>();

  beginAgentTurn(turn: ActiveAgentTurn): void {
    this.activeTurns.set(turn.agentId, {
      ...turn,
      agentName: turn.agentName.trim() || turn.agentId,
      instruction: turn.instruction.trim(),
    });
  }

  endAgentTurn(agentId: string): void {
    this.activeTurns.delete(agentId);
    for (const [filePath, marker] of this.markers.entries()) {
      if (marker.agentId === agentId) {
        this.markers.delete(filePath);
      }
    }
  }

  clearAll(): void {
    this.activeTurns.clear();
    this.markers.clear();
  }

  hasActiveSubagent(): boolean {
    for (const turn of this.activeTurns.values()) {
      if (turn.isSubagent) return true;
    }
    return false;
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
    if (!turn.isSubagent && !this.hasActiveSubagent()) return undefined;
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
    };
    this.markers.set(filePath, marker);
    return marker;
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
      if (marker && marker.agentId !== params.callerId) {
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

