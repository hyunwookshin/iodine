import { describe, expect, it } from 'vitest';
import {
  ELIDE_BATCH,
  ELIDE_MIN_CHARS,
  KEEP_RECENT_TOOL_RESULTS,
  ToolResultCompactor,
  elisionStub,
  toolCallLabel,
  toolResultSize,
} from '../src/services/toolResultCompaction';

/** A fake history entry whose content the compactor may replace. */
function entry(label: string, size: number) {
  const slot = { content: 'x'.repeat(size) };
  return { slot, result: { label, size, elide: (stub: string) => { slot.content = stub; } } };
}

describe('ToolResultCompactor', () => {
  it('keeps the recent results and elides older large ones in batches', () => {
    const compactor = new ToolResultCompactor();
    const entries = Array.from({ length: KEEP_RECENT_TOOL_RESULTS + ELIDE_BATCH }, (_, i) => entry(`read_file f${i}.ts`, 5000));

    // Until a full batch of old results qualifies, nothing changes (the request start stays stable).
    entries.slice(0, KEEP_RECENT_TOOL_RESULTS + ELIDE_BATCH - 1).forEach(e => compactor.add(e.result));
    expect(entries.every(e => e.slot.content.length === 5000)).toBe(true);

    compactor.add(entries.at(-1)!.result);
    const elided = entries.slice(0, ELIDE_BATCH);
    const kept = entries.slice(ELIDE_BATCH);
    expect(elided.map(e => e.slot.content)).toEqual(elided.map(e => elisionStub(e.result.label, 5000)));
    expect(kept.every(e => e.slot.content.length === 5000)).toBe(true);
    expect(compactor.charsElided).toBe(5000 * ELIDE_BATCH);
  });

  it('never elides small results, or the same result twice', () => {
    const compactor = new ToolResultCompactor(2, ELIDE_MIN_CHARS, 1);
    const small = entry('list_directory src', ELIDE_MIN_CHARS - 1);
    const large = entry('read_file big.ts', ELIDE_MIN_CHARS);
    let calls = 0;
    const counted = { ...large.result, elide: (stub: string) => { calls++; large.result.elide(stub); } };
    compactor.add(small.result);
    compactor.add(counted);
    for (let i = 0; i < 5; i++) compactor.add(entry(`read_file n${i}.ts`, 10).result);
    expect(small.slot.content.length).toBe(ELIDE_MIN_CHARS - 1);
    expect(large.slot.content).toContain('read_file big.ts');
    expect(calls).toBe(1);
  });

  it('counts images by their base64 size and labels calls by their main argument', () => {
    expect(toolResultSize({ content: 'abc', images: [{ data: 'x'.repeat(100) }, { data: 'y'.repeat(50) }] })).toBe(153);
    expect(toolCallLabel('read_file', { path: 'src/app.ts', start_line: 1 })).toBe('read_file src/app.ts');
    expect(toolCallLabel('run_terminal_command', { command: 'npm   test\n --watch=false', reason: 'x' })).toBe('run_terminal_command npm test --watch=false');
    expect(toolCallLabel('wait_subagent', {})).toBe('wait_subagent');
    expect(elisionStub('read_file a.ts', 12_800)).toBe('[Output of read_file a.ts (12.5 KB) was removed to save context. Call the tool again if you need it.]');
  });
});
