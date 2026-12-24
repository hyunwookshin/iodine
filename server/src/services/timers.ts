/**
 * Wake-up timers for the root agent. Instead of blocking its turn with `sleep`, the agent calls
 * `set_timer` and ends its turn; the client counts down and sends a "Timer" message into the
 * conversation when it fires, which starts the agent's next turn. The server only validates and
 * announces the timer — the client owns it, because turns are started by the client.
 */

export const MIN_TIMER_SECONDS = 5;
export const MAX_TIMER_SECONDS = 24 * 60 * 60;
export const MAX_TIMER_NOTE_LENGTH = 500;
/** Root-agent `sleep` commands longer than this are refused in favor of `set_timer`. */
export const MAX_BLOCKING_SLEEP_SECONDS = 10;

export interface TimerRequest {
  seconds: number;
  note: string;
}

/** Validates `set_timer` arguments. Models sometimes send numbers as strings, so both are accepted. */
export function parseTimerRequest(input: Record<string, unknown>): TimerRequest | { error: string } {
  const raw = typeof input.seconds === 'string' ? Number(input.seconds) : input.seconds;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { error: 'seconds is required and must be a number.' };
  }
  const seconds = Math.round(raw);
  if (seconds < MIN_TIMER_SECONDS || seconds > MAX_TIMER_SECONDS) {
    return { error: `seconds must be between ${MIN_TIMER_SECONDS} and ${MAX_TIMER_SECONDS} (24 hours).` };
  }
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (!note) {
    return { error: 'note is required: say what to do when the timer fires (e.g. "Check whether the deploy finished").' };
  }
  return { seconds, note: note.slice(0, MAX_TIMER_NOTE_LENGTH) };
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return s ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

const SLEEP_UNITS: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };

/**
 * Longest standalone `sleep <duration>` in a shell command, in seconds, or 0 if there is none.
 * Looks at each segment split on `&&`, `||`, `;`, `|` and newlines, so `sleep 300 && curl …`
 * and the `do sleep 30` of a polling loop count, but `npm run sleep-test` does not. `sleep`
 * with several operands adds them, as GNU sleep does.
 */
export function blockingSleepSeconds(command: string): number {
  let longest = 0;
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const match = segment.trim().match(/^(?:(?:do|then|else|\{)\s+)?(?:command\s+)?sleep((?:\s+\d+(?:\.\d+)?[smhd]?)+)$/);
    if (!match) continue;
    const total = match[1].trim().split(/\s+/).reduce((sum, part) => {
      const [, num, unit] = part.match(/^(\d+(?:\.\d+)?)([smhd]?)$/)!;
      return sum + Number(num) * SLEEP_UNITS[unit];
    }, 0);
    longest = Math.max(longest, total);
  }
  return longest;
}

/**
 * Subagents only run during the parent's turn, so ending the turn on a timer would abort them.
 * Returns the error `set_timer` gives while any are running.
 */
export function timerRefusalForRunningSubagents(runningNames: readonly string[]): { content: string; preview: string; error: true } | undefined {
  if (!runningNames.length) return undefined;
  return {
    content: `Timer not set: subagents are still running (${runningNames.join(', ')}). Ending your turn aborts them, because subagents only run during your turn. Call wait_subagent to wait for their results instead.`,
    preview: 'Timer refused: subagents running',
    error: true,
  };
}
