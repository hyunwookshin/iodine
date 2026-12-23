import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rootPath: '/ws' as string | null,
  executeTool: vi.fn(),
  gitSync: vi.fn(),
  requestTerminalApproval: vi.fn(),
  runTerminalCommand: vi.fn(),
}));

vi.mock('../src/state', () => ({
  get rootPath() {
    return mocks.rootPath;
  },
}));
vi.mock('../src/services/fileTools', () => ({ executeTool: mocks.executeTool }));
vi.mock('../src/services/gitTools', () => ({ gitSync: mocks.gitSync }));
vi.mock('../src/services/terminalCommands', () => ({
  requestTerminalApproval: mocks.requestTerminalApproval,
  runTerminalCommand: mocks.runTerminalCommand,
}));

import { executeAgentTool } from '../src/services/agentTools';

function makeRes() {
  const writes: string[] = [];
  const res = { write: vi.fn((chunk: string) => { writes.push(chunk); return true; }) };
  return { res: res as any, writes };
}

function parseEvent(chunk: string) {
  const [eventLine, dataLine] = chunk.trim().split('\n');
  return {
    event: eventLine.replace('event: ', ''),
    data: JSON.parse(dataLine.replace('data: ', '')),
  };
}

const live = () => ({ aborted: false });
const WS_FILE = path.join('/ws', 'src/a.ts');

beforeEach(() => {
  mocks.rootPath = '/ws';
  vi.clearAllMocks();
});

describe('open_file', () => {
  it.each([undefined, '', '   ', 42])('rejects missing/blank path (%s)', async (p) => {
    const { res } = makeRes();
    const r = await executeAgentTool('open_file', { path: p }, res, live());
    expect(r).toEqual({ content: 'path is required', preview: 'path is required', error: true });
    expect(res.write).not.toHaveBeenCalled();
  });

  it('resolves relative paths against rootPath', async () => {
    const { res, writes } = makeRes();
    const r = await executeAgentTool('open_file', { path: ' src/a.ts ', line: 3 }, res, live());
    expect(r.error).toBe(false);
    expect(parseEvent(writes[0]).data.path).toBe(WS_FILE);
  });

  it('leaves absolute paths unchanged', async () => {
    const { res, writes } = makeRes();
    await executeAgentTool('open_file', { path: '/other/b.ts' }, res, live());
    expect(parseEvent(writes[0]).data.path).toBe('/other/b.ts');
  });

  it('leaves relative paths as-is when rootPath is unset', async () => {
    mocks.rootPath = null;
    const { res, writes } = makeRes();
    await executeAgentTool('open_file', { path: 'src/a.ts' }, res, live());
    expect(parseEvent(writes[0]).data.path).toBe('src/a.ts');
  });

  it('coerces line args from strings and floats', async () => {
    const { res, writes } = makeRes();
    await executeAgentTool(
      'open_file',
      { path: 'src/a.ts', line: '12', end_line: 20.9, start_col: '4', end_col: 'abc' },
      res,
      live(),
    );
    const { event, data } = parseEvent(writes[0]);
    expect(event).toBe('open_file');
    expect(data).toMatchObject({ line: 12, endLine: 20, startCol: 4, endCol: 1 });
  });

  it('defaults line to 1, endLine to line, and omits cols', async () => {
    const { res, writes } = makeRes();
    await executeAgentTool('open_file', { path: 'src/a.ts', line: 'nope' }, res, live());
    const { data } = parseEvent(writes[0]);
    expect(data.line).toBe(1);
    expect(data.endLine).toBe(1);
    expect(data.startCol).toBeUndefined();
    expect(data.endCol).toBeUndefined();
  });

  it('does not write when aborted but still returns success', async () => {
    const { res } = makeRes();
    const r = await executeAgentTool('open_file', { path: 'src/a.ts' }, res, { aborted: true });
    expect(res.write).not.toHaveBeenCalled();
    expect(r.error).toBe(false);
  });
});

describe('switch_project', () => {
  it('only queues an inspected, in-range project once', async () => {
    const { res, writes } = makeRes();
    res.locals = { recentProjects: ['work/editor', 'work/api'] };
    const select = (index: number) => executeAgentTool('switch_project', { index }, res, live());
    expect((await select(1)).error).toBe(true);
    expect((await select(0)).content).toContain('work/api');
    expect((await select(3)).error).toBe(true);
    expect((await select(2)).error).toBe(false);
    expect((await select(1)).error).toBe(true);
    expect(writes).toHaveLength(1);
    expect(parseEvent(writes[0])).toEqual({ event: 'switch_project', data: { index: 2 } });
  });
});

describe('invoke_summary', () => {
  it('rejects missing path', async () => {
    const { res } = makeRes();
    const r = await executeAgentTool('invoke_summary', {}, res, live());
    expect(r.error).toBe(true);
  });

  it('resolves relative path and emits event', async () => {
    const { res, writes } = makeRes();
    const r = await executeAgentTool('invoke_summary', { path: 'src/a.ts' }, res, live());
    expect(parseEvent(writes[0])).toEqual({ event: 'invoke_summary', data: { path: WS_FILE } });
    expect(r.preview).toBe('Summary: a.ts');
  });
});

describe('git_commit_compose', () => {
  it('rejects blank message', async () => {
    const { res } = makeRes();
    const r = await executeAgentTool('git_commit_compose', { message: '  ' }, res, live());
    expect(r.error).toBe(true);
    expect(res.write).not.toHaveBeenCalled();
  });

  it('emits trimmed message', async () => {
    const { res, writes } = makeRes();
    const r = await executeAgentTool('git_commit_compose', { message: ' fix: x \n' }, res, live());
    expect(parseEvent(writes[0])).toEqual({ event: 'git_commit_compose', data: { message: 'fix: x' } });
    expect(r.error).toBe(false);
  });
});

describe('git_sync', () => {
  it('delegates to gitSync with response, abortSignal, toolCallId, and redact flag', async () => {
    mocks.gitSync.mockResolvedValue({ content: 'Synced', preview: 'Synced', error: false });
    const { res } = makeRes();
    const signal = live();
    const r = await executeAgentTool('git_sync', { remote: 'upstream' }, res, signal, 'sync-call');
    expect(mocks.gitSync).toHaveBeenCalledWith({ remote: 'upstream' }, res, signal, 'sync-call', true);
    expect(r).toEqual({ content: 'Synced', preview: 'Synced', error: false });
  });
});

describe('fallthrough to fileTools', () => {
  it('delegates unknown tools to executeTool', async () => {
    mocks.executeTool.mockResolvedValue({ content: 'ok', preview: 'ok', error: false });
    const { res } = makeRes();
    const input = { path: 'x' };
    const r = await executeAgentTool('read_file', input, res, live(), 'call-1');
    expect(mocks.executeTool).toHaveBeenCalledWith('read_file', input, 'call-1');
    expect(r.content).toBe('ok');
  });
});

describe('run_terminal_command', () => {
  it.each([
    [{ command: 'ls' }],
    [{ reason: 'why' }],
    [{ command: '  ', reason: 'why' }],
  ])('requires command and reason (%j)', async (input) => {
    const { res } = makeRes();
    const r = await executeAgentTool('run_terminal_command', input, res, live());
    expect(r.error).toBe(true);
    expect(mocks.requestTerminalApproval).not.toHaveBeenCalled();
  });

  it('does not run when approval is rejected', async () => {
    mocks.requestTerminalApproval.mockResolvedValue(false);
    const { res } = makeRes();
    const r = await executeAgentTool('run_terminal_command', { command: 'ls', reason: 'r' }, res, live(), 't1');
    expect(r).toMatchObject({ error: true, preview: 'Command rejected by user' });
    expect(mocks.runTerminalCommand).not.toHaveBeenCalled();
  });

  it('asks approval then runs, streaming output', async () => {
    mocks.requestTerminalApproval.mockResolvedValue(true);
    mocks.runTerminalCommand.mockImplementation(async (_req, onOutput) => {
      onOutput('stdout', 'hello');
      return { content: 'done', preview: 'done', error: false };
    });
    const { res, writes } = makeRes();
    const signal = live();
    const r = await executeAgentTool(
      'run_terminal_command',
      { command: ' ls ', reason: ' r ', longRunning: true },
      res,
      signal,
      't1',
    );
    const req = { id: 't1', command: 'ls', reason: 'r', longRunning: true };
    expect(mocks.requestTerminalApproval).toHaveBeenCalledWith(req, res, signal);
    expect(mocks.runTerminalCommand).toHaveBeenCalledWith({ ...req, planning: false }, expect.any(Function));
    expect(parseEvent(writes[0])).toEqual({
      event: 'command_output',
      data: { id: 't1', stream: 'stdout', data: 'hello' },
    });
    expect(r.content).toBe('done');
  });

  it('generates an id when toolCallId is missing and treats non-true longRunning as false', async () => {
    mocks.requestTerminalApproval.mockResolvedValue(false);
    const { res } = makeRes();
    await executeAgentTool('run_terminal_command', { command: 'ls', reason: 'r', longRunning: 'yes' }, res, live());
    const [req] = mocks.requestTerminalApproval.mock.calls[0];
    expect(typeof req.id).toBe('string');
    expect(req.id.length).toBeGreaterThan(0);
    expect(req.longRunning).toBe(false);
  });

  it('suppresses streamed output after abort', async () => {
    mocks.requestTerminalApproval.mockResolvedValue(true);
    const signal = live();
    mocks.runTerminalCommand.mockImplementation(async (_req, onOutput) => {
      signal.aborted = true;
      onOutput('stdout', 'late');
      return { content: 'done', preview: 'done', error: false };
    });
    const { res } = makeRes();
    await executeAgentTool('run_terminal_command', { command: 'ls', reason: 'r' }, res, signal, 't1');
    expect(res.write).not.toHaveBeenCalled();
  });
});

describe('secret redaction', () => {
  // Built from parts so this file's own source doesn't contain a raw key.
  const KEY = 'sk-' + 'proj-' + 'abcdefghijklmnopqrstuvwx1234';
  const FILE = `OPENAI_API_KEY=${KEY}\nconst x = 1;`;

  it('masks secrets in tool results by default', async () => {
    mocks.executeTool.mockResolvedValue({ content: FILE, preview: `line: ${KEY}`, error: false });
    const { res } = makeRes();
    const r = await executeAgentTool('read_file', { path: '.env' }, res, live(), 'c1');
    expect(r.content).not.toContain(KEY);
    expect(r.content).toMatch(/\[REDACTED:\*+\]/);
    expect(r.content).toContain('const x = 1;');
    expect(r.preview).not.toContain(KEY);
    expect(r.error).toBe(false);
  });

  it('masks secrets in terminal output and live streamed command_output chunks (including split chunks)', async () => {
    mocks.requestTerminalApproval.mockResolvedValue(true);
    mocks.runTerminalCommand.mockImplementation(async (_req, onOutput) => {
      // Split the secret across two chunks on the same line
      onOutput('stdout', 'OPENAI_API_KEY=sk-proj-');
      onOutput('stdout', 'abcdefghijklmnopqrstuvwx1234\nvisible=ok\n');
      onOutput('stderr', `ERR: ${KEY}`);
      return { content: `$ env\n${KEY}`, preview: 'env', error: false };
    });
    const { res, writes } = makeRes();
    const r = await executeAgentTool('run_terminal_command', { command: 'env', reason: 'r' }, res, live(), 't1', true);
    expect(r.content).not.toContain(KEY);
    const streamedText = writes.map(w => parseEvent(w).data.data as string).join('');
    expect(streamedText).not.toContain(KEY);
    expect(streamedText).toMatch(/\[REDACTED:\*+\]/);
    expect(streamedText).toContain('visible=ok');
  });

  it('leaves live terminal output unredacted when redaction is off', async () => {
    mocks.requestTerminalApproval.mockResolvedValue(true);
    mocks.runTerminalCommand.mockImplementation(async (_req, onOutput) => {
      onOutput('stdout', `OPENAI_API_KEY=${KEY}\n`);
      return { content: `$ env\n${KEY}`, preview: 'env', error: false };
    });
    const { res, writes } = makeRes();
    await executeAgentTool('run_terminal_command', { command: 'env', reason: 'r' }, res, live(), 't1', false);
    const streamedText = writes.map(w => parseEvent(w).data.data as string).join('');
    expect(streamedText).toContain(KEY);
  });

  it('leaves tool results untouched when redaction is off', async () => {
    mocks.executeTool.mockResolvedValue({ content: FILE, preview: 'p', error: false });
    const { res } = makeRes();
    const r = await executeAgentTool('read_file', { path: '.env' }, res, live(), 'c1', false);
    expect(r.content).toBe(FILE);
  });
});

describe('wake-up timers instead of blocking sleeps', () => {
  beforeEach(() => {
    mocks.runTerminalCommand.mockReset();
    mocks.requestTerminalApproval.mockReset();
  });

  it('announces a timer to the client and tells the agent to end its turn', async () => {
    const { res, writes } = makeRes();
    const r = await executeAgentTool('set_timer', { seconds: '300', note: ' Check the deploy ' }, res, live(), 'toolu_t1');
    expect(r.error).toBe(false);
    expect(r.content).toMatch(/Timer set for 5m\. End your turn now/);
    expect(parseEvent(writes[0])).toEqual({ event: 'timer_set', data: { id: 'toolu_t1', seconds: 300, note: 'Check the deploy' } });
  });

  it('rejects bad timer arguments without announcing anything', async () => {
    for (const input of [{ seconds: 2, note: 'x' }, { seconds: 999999, note: 'x' }, { seconds: 60, note: '  ' }, { note: 'x' }]) {
      const { res } = makeRes();
      const r = await executeAgentTool('set_timer', input, res, live(), 'toolu_bad');
      expect(r.error).toBe(true);
      expect(res.write).not.toHaveBeenCalled();
    }
  });

  it('refuses a long sleep from the root agent without running it, but allows short ones', async () => {
    mocks.runTerminalCommand.mockResolvedValue({ content: 'ok', preview: 'ok', error: false });
    const opts = { autoApproveTerminal: true };
    const { res } = makeRes();
    const blocked = await executeAgentTool('run_terminal_command', { command: 'sleep 300 && curl -s https://example.com', reason: 'wait for deploy' }, res, live(), 'c1', true, opts);
    expect(blocked.error).toBe(true);
    expect(blocked.content).toMatch(/would block the conversation\. Call set_timer/);
    expect(mocks.runTerminalCommand).not.toHaveBeenCalled();

    const short = await executeAgentTool('run_terminal_command', { command: 'sleep 3 && curl -s localhost:3000', reason: 'server start' }, res, live(), 'c2', true, opts);
    expect(short.error).toBe(false);
    expect(mocks.runTerminalCommand).toHaveBeenCalledTimes(1);
  });

  it('leaves subagents free to sleep, and does not give them set_timer', async () => {
    mocks.runTerminalCommand.mockResolvedValue({ content: 'ok', preview: 'ok', error: false });
    const opts = { autoApproveTerminal: true, isSubagent: true };
    const { res } = makeRes();
    const slept = await executeAgentTool('run_terminal_command', { command: 'sleep 60', reason: 'wait' }, res, live(), 'c3', true, opts);
    expect(slept.error).toBe(false);
    const timer = await executeAgentTool('set_timer', { seconds: 60, note: 'x' }, res, live(), 'c4', true, opts);
    expect(timer.content).toMatch(/disabled in subagents/);
  });
});
