import { describe, expect, it } from 'vitest';
import { extractAgentContextFiles } from './contextFiles';
import type { UIBlock, UIMessage } from '../types';

const WS = '/home/me/project';

function tool(name: string, path: unknown, extra: Partial<Extract<UIBlock, { type: 'tool' }>> = {}): UIBlock {
  return { type: 'tool', id: `${name}-${String(path)}`, name, input: { path }, result: 'ok', pending: false, ...extra };
}

function assistant(timestamp: number, blocks: UIBlock[]): UIMessage {
  return { id: `m${timestamp}`, role: 'assistant', blocks, isStreaming: false, timestamp };
}

describe('extractAgentContextFiles', () => {
  it('keeps edited and opened files and ignores read_file', () => {
    const files = extractAgentContextFiles([{ uiMessages: [assistant(1, [
      tool('read_file', `${WS}/a.ts`),
      tool('edit_file', `${WS}/b.ts`),
      tool('write_file', 'c.ts'),
      tool('open_file', `${WS}/d.ts`),
      tool('run_terminal_command', `${WS}/e.ts`),
    ])] }], WS);

    expect(files.map(f => f.relPath).sort()).toEqual(['b.ts', 'c.ts', 'd.ts']);
    expect(files.find(f => f.relPath === 'c.ts')?.path).toBe(`${WS}/c.ts`);
  });

  it('skips pending and errored calls', () => {
    const files = extractAgentContextFiles([{ uiMessages: [assistant(1, [
      tool('edit_file', 'pending.ts', { pending: true }),
      tool('edit_file', 'failed.ts', { error: true }),
    ])] }], WS);
    expect(files).toEqual([]);
  });

  it('deduplicates relative and absolute forms and merges flags', () => {
    const files = extractAgentContextFiles([
      { uiMessages: [assistant(1, [tool('open_file', './src/x.ts')])] },
      { uiMessages: [assistant(2, [tool('edit_file', `${WS}/src/x.ts`)])] },
    ], WS);
    expect(files).toEqual([{ path: `${WS}/src/x.ts`, relPath: 'src/x.ts', edited: true, opened: true, lastSeen: 2 }]);
  });

  it('sorts most recent first, later calls winning within a message', () => {
    const files = extractAgentContextFiles([
      { uiMessages: [assistant(10, [tool('edit_file', 'old.ts')])] },
      { uiMessages: [assistant(20, [tool('edit_file', 'first.ts'), tool('edit_file', 'second.ts')])] },
    ], WS);
    expect(files.map(f => f.relPath)).toEqual(['second.ts', 'first.ts', 'old.ts']);
  });

  it('drops paths outside the workspace and non-string paths', () => {
    const files = extractAgentContextFiles([{ uiMessages: [
      { id: 'u', role: 'user', content: 'hi', timestamp: 0 },
      assistant(1, [
        tool('edit_file', '/etc/passwd'),
        tool('edit_file', '../outside.ts'),
        tool('edit_file', `${WS}-other/file.ts`),
        tool('edit_file', 42),
      ]),
    ] }], WS);
    expect(files).toEqual([]);
  });
});
