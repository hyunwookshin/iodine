import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rootPath: null as string | null,
  execFile: vi.fn(),
  requestCommandApprovalOnce: vi.fn(),
}));

vi.mock('../src/state', () => ({
  get rootPath() {
    return mocks.rootPath;
  },
}));

vi.mock('child_process', () => ({
  execFile: mocks.execFile,
}));

vi.mock('../src/services/terminalCommands', () => ({
  requestCommandApprovalOnce: mocks.requestCommandApprovalOnce,
}));

import { gitCommit, gitSync } from '../src/services/gitTools';

type ExecResponder = (
  args: string[],
) => { exitCode?: number; stdout?: string; stderr?: string; errMessage?: string };

function mockGit(responder: ExecResponder) {
  mocks.execFile.mockImplementation(
    (_cmd: string, args: string[], _opts: unknown, cb: (err: unknown, stdout: string, stderr: string) => void) => {
      const res = responder(args);
      const stdout = res.stdout ?? '';
      const stderr = res.stderr ?? '';
      if (!res.exitCode && !res.errMessage) {
        cb(null, stdout, stderr);
      } else {
        const err = Object.assign(new Error(res.errMessage ?? (stderr || 'git failed')), {
          code: res.exitCode ?? 1,
        });
        cb(err, stdout, stderr);
      }
    },
  );
}

function makeRes() {
  const writes: string[] = [];
  const res = { write: vi.fn((chunk: string) => { writes.push(chunk); return true; }) };
  return { res: res as any, writes };
}

const live = () => ({ aborted: false });

let tmpWs = '';

beforeAll(() => {
  tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-git-tools-'));
});

afterAll(() => {
  if (tmpWs) fs.rmSync(tmpWs, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.rootPath = tmpWs;
  vi.clearAllMocks();
});

describe('gitCommit', () => {
  it('requires an open workspace and non-empty message', async () => {
    mocks.rootPath = null;
    expect(await gitCommit({ message: 'feat: x' })).toMatchObject({ error: true, content: 'No workspace open' });

    mocks.rootPath = tmpWs;
    expect(await gitCommit({ message: '   ' })).toMatchObject({ error: true, content: 'message is required' });
  });

  it('rejects conflicting stage_all and files', async () => {
    const r = await gitCommit({ message: 'fix: a', stage_all: true, files: ['a.ts'] });
    expect(r.error).toBe(true);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('rejects paths escaping the workspace', async () => {
    const r = await gitCommit({ message: 'fix: a', files: ['../outside.ts'] });
    expect(r.error).toBe(true);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('commits staged changes directly and bubbles git output', async () => {
    mockGit((args) => {
      if (args[0] === 'diff') return { exitCode: 1 };
      if (args[0] === 'commit') {
        return { stdout: '[master abc1234] feat: add tools\n 1 file changed, 10 insertions(+)\n' };
      }
      return {};
    });

    const r = await gitCommit({ message: 'feat: add tools' });
    expect(r.error).toBe(false);
    expect(mocks.requestCommandApprovalOnce).not.toHaveBeenCalled();
    expect(r.content).toContain('[master abc1234] feat: add tools');
    expect(mocks.execFile.mock.calls.map(c => c[1])).toEqual([
      ['diff', '--cached', '--quiet', '--ignore-submodules=none'],
      ['commit', '-m', 'feat: add tools'],
    ]);
  });

  it('stages everything by default when nothing is staged', async () => {
    mockGit(() => ({}));
    const r = await gitCommit({ message: 'all' });
    expect(r.error).toBe(false);
    expect(mocks.execFile.mock.calls.map(c => c[1])).toEqual([
      ['diff', '--cached', '--quiet', '--ignore-submodules=none'],
      ['add', '-A'],
      ['commit', '-m', 'all'],
    ]);
  });

  it('stops if checking staged changes fails', async () => {
    mockGit(() => ({ exitCode: 128 }));
    expect((await gitCommit({ message: 'test' })).error).toBe(true);
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
  });

  it('respects explicit staged-only requests', async () => {
    mockGit(() => ({}));
    await gitCommit({ message: 'only', stage_all: false });
    expect(mocks.execFile.mock.calls.map(c => c[1])).toEqual([['commit', '-m', 'only']]);
  });

  it('stages specified files then commits', async () => {
    mockGit((args) => {
      if (args[0] === 'commit') return { stdout: '[master 111] fix: b\n' };
      return {};
    });

    const r = await gitCommit({ message: 'fix: b', files: [path.join(tmpWs, 'src/a.ts'), 'src/b.ts'] });
    expect(r.error).toBe(false);
    expect(mocks.execFile.mock.calls.map(c => c[1])).toEqual([
      ['add', '--', 'src/a.ts', 'src/b.ts'],
      ['commit', '-m', 'fix: b'],
    ]);
  });

  it('stages all with git add -A when stage_all is true', async () => {
    mockGit((args) => (args[0] === 'commit' ? { stdout: '[master 222] chore: all\n' } : {}));

    const r = await gitCommit({ message: 'chore: all', stage_all: true });
    expect(r.error).toBe(false);
    expect(mocks.execFile.mock.calls.map(c => c[1])).toEqual([
      ['add', '-A'],
      ['commit', '-m', 'chore: all'],
    ]);
  });

  it('bubbles error output when git commit fails', async () => {
    mockGit(() => ({ exitCode: 1, stdout: 'On branch master\nnothing to commit\n' }));
    const r = await gitCommit({ message: 'empty' });
    expect(r.error).toBe(true);
    expect(r.content).toContain('nothing to commit');
  });
});

describe('gitSync', () => {
  it('syncs without approval when working tree has no staged or unstaged changes', async () => {
    mockGit((args) => {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'master\n' };
      if (args[0] === 'status') return { stdout: '?? untracked.txt\n' };
      if (args[0] === 'rev-parse' && args[3] === '@{u}') return { stdout: 'origin/master\n' };
      if (args[0] === 'pull') return { stdout: 'Already up to date.\n' };
      if (args[0] === 'push') return { stderr: 'To origin\n   aaa..bbb  master -> master\n' };
      return {};
    });

    const { res } = makeRes();
    const r = await gitSync({}, res, live(), 'sync-1');
    expect(r.error).toBe(false);
    expect(mocks.requestCommandApprovalOnce).not.toHaveBeenCalled();
    expect(r.content).toContain('Already up to date.');
    expect(r.content).toContain('master -> master');
    expect(mocks.execFile.mock.calls.map(c => c[1])).toEqual([
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      ['status', '--porcelain'],
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      ['pull', '--rebase'],
      ['push', '--set-upstream', 'origin', 'master'],
    ]);
  });

  it('requests approval when there are unstaged changes and aborts if rejected', async () => {
    mockGit((args) => {
      if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { stdout: 'master\n' };
      if (args[0] === 'status') return { stdout: ' M src/app.ts\n' };
      if (args[0] === 'rev-parse' && args[3] === '@{u}') return { stdout: 'origin/master\n' };
      return {};
    });
    mocks.requestCommandApprovalOnce.mockResolvedValue(false);

    const { res } = makeRes();
    const r = await gitSync({}, res, live(), 'sync-2');
    expect(r.error).toBe(true);
    expect(r.preview).toBe('Sync rejected by user');
    expect(mocks.requestCommandApprovalOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sync-2',
        command: 'git pull --rebase --autostash && git push --set-upstream origin master',
      }),
      res,
      expect.any(Object),
    );
    expect(mocks.execFile.mock.calls.some(c => c[1][0] === 'pull' || c[1][0] === 'push')).toBe(false);
  });

  it('requests approval for staged changes and runs pull --rebase --autostash then push when approved', async () => {
    mockGit((args) => {
      if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { stdout: 'master\n' };
      if (args[0] === 'status') return { stdout: 'M  src/staged.ts\n' };
      if (args[0] === 'rev-parse' && args[3] === '@{u}') return { stdout: 'origin/master\n' };
      if (args[0] === 'pull') return { stdout: 'Successfully rebased and updated refs/heads/master.\n' };
      if (args[0] === 'push') return { stderr: 'Everything up-to-date\n' };
      return {};
    });
    mocks.requestCommandApprovalOnce.mockResolvedValue(true);

    const { res, writes } = makeRes();
    const r = await gitSync({}, res, live(), 'sync-3');
    expect(r.error).toBe(false);
    expect(mocks.requestCommandApprovalOnce).toHaveBeenCalledTimes(1);
    expect(mocks.execFile.mock.calls.map(c => c[1])).toContainEqual(['pull', '--rebase', '--autostash']);
    expect(mocks.execFile.mock.calls.map(c => c[1])).toContainEqual(['push', '--set-upstream', 'origin', 'master']);
    expect(r.content).toContain('Successfully rebased');
    expect(r.content).toContain('Everything up-to-date');
    expect(writes.length).toBeGreaterThan(0);
  });

  it('stops before pushing and bubbles stderr when pull --rebase fails', async () => {
    mockGit((args) => {
      if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { stdout: 'master\n' };
      if (args[0] === 'status') return { stdout: '' };
      if (args[0] === 'rev-parse' && args[3] === '@{u}') return { stdout: 'origin/master\n' };
      if (args[0] === 'pull') return { exitCode: 1, stderr: 'CONFLICT (content): Merge conflict in foo.ts\n' };
      return {};
    });

    const { res } = makeRes();
    const r = await gitSync({}, res, live(), 'sync-4');
    expect(r.error).toBe(true);
    expect(r.content).toContain('Merge conflict in foo.ts');
    expect(mocks.execFile.mock.calls.some(c => c[1][0] === 'push')).toBe(false);
  });

  it('skips pull and pushes when remote branch does not exist yet', async () => {
    mockGit((args) => {
      if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { stdout: 'feat/new\n' };
      if (args[0] === 'status') return { stdout: '' };
      if (args[0] === 'rev-parse' && args[3] === '@{u}') return { exitCode: 128, stderr: 'no upstream' };
      if (args[0] === 'ls-remote') return { exitCode: 2 };
      if (args[0] === 'push') return { stderr: '* [new branch] feat/new -> feat/new\n' };
      return {};
    });

    const { res } = makeRes();
    const r = await gitSync({}, res, live(), 'sync-5');
    expect(r.error).toBe(false);
    expect(r.content).toContain('Remote branch origin/feat/new does not exist yet; skipping pull --rebase.');
    expect(r.content).toContain('[new branch]');
  });

  it('rejects detached HEAD when no branch override is given', async () => {
    mockGit((args) => {
      if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { stdout: 'HEAD\n' };
      return {};
    });

    const { res } = makeRes();
    const r = await gitSync({}, res, live(), 'sync-6');
    expect(r.error).toBe(true);
    expect(r.content).toContain('detached HEAD');
  });
});
