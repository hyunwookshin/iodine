/**
 * Keeps a long agent turn inside the model's context window. Every tool result stays in the
 * request until the turn ends, so a turn that reads many files keeps growing. Once there are more
 * than KEEP_RECENT_TOOL_RESULTS results, older large ones (and any image) are replaced in place
 * with a short stub naming the call, which the model can repeat if it needs the output again.
 *
 * Each provider loop registers its results with a ToolResultCompactor and supplies how to replace
 * one in its own message format; the policy lives here. Later work can add summarizing near the
 * context limit (instead of only eliding) and report how much was elided.
 */

/** The most recent tool results are always kept in full. */
export const KEEP_RECENT_TOOL_RESULTS = 6;
/** Older results smaller than this stay; eliding them saves little. Images always count as large. */
export const ELIDE_MIN_CHARS = 2000;
/**
 * Elide only once this many old results qualify, then all of them. Providers cache the unchanged
 * start of a request (OpenAI and Gemini do so automatically), so batching keeps that start stable
 * between batches instead of changing it on every tool call.
 */
export const ELIDE_BATCH = 4;

export interface CompactableToolResult {
  /** Short description of the call, e.g. "read_file src/app.ts". */
  label: string;
  /** Characters this result adds to the request (base64 length for images). */
  size: number;
  /** Replaces the result in the provider's history with `stub`. */
  elide: (stub: string) => void;
}

export function elisionStub(label: string, size: number): string {
  const amount = size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} characters`;
  return `[Output of ${label} (${amount}) was removed to save context. Call the tool again if you need it.]`;
}

/** "read_file src/app.ts", "run_terminal_command npm test", … from the call's main argument. */
export function toolCallLabel(name: string, input: unknown): string {
  const args = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const main = ['path', 'command', 'query', 'url', 'summary', 'subagent_id']
    .map(key => args[key])
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (!main) return name;
  const oneLine = main.replace(/\s+/g, ' ').trim();
  return `${name} ${oneLine.length > 80 ? `${oneLine.slice(0, 80)}…` : oneLine}`;
}

/** Characters a tool result adds to the request: its text plus any attached images. */
export function toolResultSize(result: { content: string; images?: readonly { data: string }[] }): number {
  return result.content.length + (result.images ?? []).reduce((sum, image) => sum + image.data.length, 0);
}

export class ToolResultCompactor {
  private readonly results: (CompactableToolResult & { elided: boolean })[] = [];
  private elidedChars = 0;

  constructor(
    private readonly keepRecent = KEEP_RECENT_TOOL_RESULTS,
    private readonly minChars = ELIDE_MIN_CHARS,
    private readonly batch = ELIDE_BATCH,
  ) {}

  /** Registers a result just added to the history; elides old large results once a batch has built up. */
  add(result: CompactableToolResult): void {
    this.results.push({ ...result, elided: false });
    const due = this.results
      .slice(0, Math.max(0, this.results.length - this.keepRecent))
      .filter(old => !old.elided && old.size >= this.minChars);
    if (due.length < this.batch) return;
    for (const old of due) {
      old.elide(elisionStub(old.label, old.size));
      old.elided = true;
      this.elidedChars += old.size;
    }
  }

  /** Characters removed from this turn's requests so far. */
  get charsElided(): number {
    return this.elidedChars;
  }
}
