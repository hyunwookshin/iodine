import { AntigravitySubagentRuntime } from './antigravity';
import { ClaudeCodeSubagentRuntime } from './claudeCode';
import { LocalProcessSubagentRuntime } from './localProcessRuntime';
import {
  RUNTIME_CAPABILITIES,
  type SubagentCapabilities,
  type SubagentHandle,
  type SubagentRuntime,
  type SubagentRuntimeKind,
  type SubagentSpawnParams,
} from './types';

/**
 * Extension wrapper for planned runtimes (SSH remote terminal, Docker container).
 * Exposes the runtime's capability profile so tool filtering and UI metadata
 * already know what each runtime allows once a concrete implementation is plugged in.
 */
export class PlannedSubagentRuntime implements SubagentRuntime {
  constructor(
    readonly kind: SubagentRuntimeKind,
    readonly capabilities: SubagentCapabilities,
    private readonly reason: string,
  ) {}

  async spawn(_params: SubagentSpawnParams): Promise<SubagentHandle> {
    throw new Error(this.reason);
  }
}

export class SubagentRuntimeRegistry {
  private readonly runtimes = new Map<SubagentRuntimeKind, SubagentRuntime>();

  constructor() {
    this.register(new LocalProcessSubagentRuntime());
    this.register(new ClaudeCodeSubagentRuntime());
    this.register(new AntigravitySubagentRuntime());
    this.register(new PlannedSubagentRuntime(
      'ssh',
      RUNTIME_CAPABILITIES.ssh,
      'Remote SSH terminal subagent runtime is not yet configured. Use runtime "local" for now.',
    ));
    this.register(new PlannedSubagentRuntime(
      'docker',
      RUNTIME_CAPABILITIES.docker,
      'Docker container subagent runtime is not yet configured. Use runtime "local" for now.',
    ));
  }

  register(runtime: SubagentRuntime): void {
    this.runtimes.set(runtime.kind, runtime);
  }

  get(kind: SubagentRuntimeKind): SubagentRuntime | undefined {
    return this.runtimes.get(kind);
  }

  listKinds(): SubagentRuntimeKind[] {
    return Array.from(this.runtimes.keys());
  }
}

export const defaultSubagentRuntimeRegistry = new SubagentRuntimeRegistry();

