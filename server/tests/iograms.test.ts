import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rankIograms, recentCommitFiles, resolveGitContext, resolveIogramContext } from '../src/services/iogramMatch';
import {
  deleteIogram,
  graphFiles,
  iogramsDir,
  listIograms,
  readIogram,
  saveIogram,
  type IogramSummary,
  type StoredGraph,
} from '../src/services/iogramStore';

let root: string;
let cacheRoot: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-iogram-ws-')));
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-iogram-cache-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(cacheRoot, { recursive: true, force: true });
});

function write(rel: string) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), 'x\n');
}

const graphOf = (...files: string[]): StoredGraph => ({
  nodes: [{ id: 'n', name: 'N', files: files.map(f => ({ path: f })) } as never],
  edges: [],
});

const summary = (id: string, files: string[], updatedAt = 1): IogramSummary =>
  ({ id, title: id, createdAt: updatedAt, updatedAt, nodeCount: 1, files });

describe('iogram store', () => {
  it('creates, updates, lists newest first, and deletes iograms', async () => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 5));
    const first = saveIogram(root, { graph: graphOf('a.ts'), title: 'First' }, cacheRoot);
    await tick();
    const second = saveIogram(root, { graph: graphOf('b.ts') }, cacheRoot);
    expect(second.title).toBe('Whole workspace');
    expect(listIograms(root, cacheRoot).map(i => i.id)).toEqual([second.id, first.id]);

    await tick();
    const updated = saveIogram(root, { id: first.id, graph: graphOf('a.ts', 'c.ts') }, cacheRoot);
    expect(updated.title).toBe('First');
    expect(updated.createdAt).toBe(first.createdAt);
    const listed = listIograms(root, cacheRoot);
    expect(listed[0]).toMatchObject({ id: first.id, files: ['a.ts', 'c.ts'], nodeCount: 1 });
    expect(readIogram(root, first.id, cacheRoot)?.graph.nodes).toHaveLength(1);

    expect(deleteIogram(root, second.id, cacheRoot)).toBe(true);
    expect(deleteIogram(root, '../escape', cacheRoot)).toBe(false);
    expect(listIograms(root, cacheRoot).map(i => i.id)).toEqual([first.id]);
  });

  it('migrates the single legacy system-graph.json once', () => {
    const cacheDir = path.join(cacheRoot, crypto.createHash('md5').update(root).digest('hex'));
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'system-graph.json'), JSON.stringify({ ...graphOf('server/app.ts'), focus: { anchor: 'server/app.ts', fileCount: 3 } }));

    const [migrated] = listIograms(root, cacheRoot);
    expect(migrated).toMatchObject({ title: 'Around server/app.ts', files: ['server/app.ts'] });
    expect(fs.existsSync(path.join(cacheDir, 'system-graph.json'))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'system-graph.json.migrated'))).toBe(true);
    expect(listIograms(root, cacheRoot)).toHaveLength(1);
    expect(fs.readdirSync(iogramsDir(root, cacheRoot))).toHaveLength(1);
  });

  it('normalizes file refs to workspace-relative paths and drops outside ones', () => {
    const graph = graphOf('./src/a.ts', path.join(root, 'src/b.ts'), '/etc/passwd', '../x.ts', 'src/a.ts');
    expect(graphFiles(root, graph)).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

describe('rankIograms', () => {
  const iograms = [
    summary('whole', ['server/src/app.ts', 'server/src/routes/agent.ts', 'client/src/App.tsx', 'README.md'], 1),
    summary('subagents', ['server/src/services/subagents/subagentManager.ts', 'server/src/services/subagents/types.ts'], 2),
    summary('client', ['client/src/components/right/SystemView.tsx'], 3),
  ];

  it('prefers the iogram referencing the active file, then focus, then recency', () => {
    const ranked = rankIograms(iograms, [
      { path: 'server/src/services/subagents/subagentManager.ts', weight: 3 },
      { path: 'client/src/App.tsx', weight: 1 },
    ]);
    expect(ranked.map(r => r.id)).toEqual(['subagents', 'whole', 'client']);
    expect(ranked[0].covers).toBe(true);
  });

  it('counts a file in a referenced folder as covered, but a shared ancestor only weakly', () => {
    const [sameFolder] = rankIograms(iograms, [{ path: 'server/src/services/subagents/newFile.ts', weight: 1 }]);
    expect(sameFolder).toMatchObject({ id: 'subagents', covers: true });

    const ancestorOnly = rankIograms([iograms[2]], [{ path: 'client/src/hooks/useThing.ts', weight: 1 }]);
    expect(ancestorOnly[0].covers).toBe(false);
    expect(ancestorOnly[0].score).toBeGreaterThan(0);
  });

  it('matches root-level files only against iograms that reference root-level files', () => {
    const ranked = rankIograms(iograms, [{ path: 'package.json', weight: 1 }]);
    expect(ranked.map(r => r.id)).toEqual(['whole']);
    expect(rankIograms(iograms, [{ path: 'docs/unrelated/x.md', weight: 1 }])).toEqual([]);
  });
});

describe('resolveIogramContext', () => {
  it('uses open tabs first, weighting the active and unsaved ones', async () => {
    write('src/a.ts');
    write('src/b.ts');
    write('src/c.ts');
    const context = await resolveIogramContext(root, {
      openFiles: [{ path: path.join(root, 'src/c.ts') }, { path: 'src/b.ts', dirty: true }, { path: 'src/a.ts', active: true }, { path: 'src/gone.ts', active: true }],
      agentFiles: ['src/a.ts'],
    });
    expect(context).toEqual({
      tier: 'open',
      files: [{ path: 'src/a.ts', weight: 3 }, { path: 'src/b.ts', weight: 2 }, { path: 'src/c.ts', weight: 1 }],
    });
  });

  it('falls back to agent-touched files, then files from the last 5 commits', async () => {
    write('agent/touched.ts');
    expect(await resolveIogramContext(root, { openFiles: [], agentFiles: ['agent/touched.ts', 'agent/deleted.ts'] }))
      .toEqual({ tier: 'agent', files: [{ path: 'agent/touched.ts', weight: 1 }] });

    expect(await resolveIogramContext(root, {})).toEqual({ tier: null, files: [] });

    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    for (let i = 0; i < 7; i++) {
      write(`c/file${i}.ts`);
      git('add', '.');
      git('commit', '-q', '-m', `c${i}`);
    }
    fs.rmSync(path.join(root, 'c/file6.ts'));
    const commits = await recentCommitFiles(root);
    expect(commits).toEqual(['c/file5.ts', 'c/file4.ts', 'c/file3.ts', 'c/file2.ts']);
    expect((await resolveIogramContext(root, {})).tier).toBe('commits');
  });
});

describe('resolveGitContext', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  const commit = (cwd: string, message: string) => {
    git(cwd, 'add', '-A');
    git(cwd, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '-m', message);
  };
  const sorted = (context: Awaited<ReturnType<typeof resolveGitContext>>) =>
    context && { source: context.source, files: [...context.files].sort() };

  it('combines staged, unstaged and new files once each, skipping ignored and deleted files', async () => {
    git(root, 'init', '-q');
    write('.gitignore');
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n');
    write('src/staged.ts');
    write('src/both.ts');
    write('src/unstaged.ts');
    write('src/deleted.ts');
    write('src/untouched.ts');
    commit(root, 'init');

    fs.appendFileSync(path.join(root, 'src/staged.ts'), 'staged\n');
    fs.appendFileSync(path.join(root, 'src/both.ts'), 'staged\n');
    git(root, 'add', 'src/staged.ts', 'src/both.ts');
    fs.appendFileSync(path.join(root, 'src/both.ts'), 'unstaged\n');
    fs.appendFileSync(path.join(root, 'src/unstaged.ts'), 'unstaged\n');
    write('src/new/created.ts');
    write('ignored/build.ts');
    fs.rmSync(path.join(root, 'src/deleted.ts'));

    expect(sorted(await resolveGitContext(root))).toEqual({
      source: 'changes',
      files: ['src/both.ts', 'src/new/created.ts', 'src/staged.ts', 'src/unstaged.ts'],
    });
  });

  it('uses only the last commit when the working tree is clean', async () => {
    git(root, 'init', '-q');
    write('a.ts');
    commit(root, 'first');
    write('b.ts');
    write('c/d.ts');
    commit(root, 'second');
    fs.rmSync(path.join(root, 'c/d.ts'));
    commit(root, 'third: delete d');
    write('e.ts');
    fs.appendFileSync(path.join(root, 'b.ts'), 'more\n');
    commit(root, 'fourth');

    expect(sorted(await resolveGitContext(root))).toEqual({ source: 'lastCommit', files: ['b.ts', 'e.ts'] });
  });

  it('gives nothing when the only change is a deletion, without falling back to the last commit', async () => {
    git(root, 'init', '-q');
    write('keep.ts');
    write('gone.ts');
    commit(root, 'init');
    fs.rmSync(path.join(root, 'gone.ts'));
    expect(await resolveGitContext(root)).toBeNull();
  });

  it('gives nothing outside a repository, or with no history and nothing new', async () => {
    expect(await resolveGitContext(root)).toBeNull();
    git(root, 'init', '-q');
    expect(await resolveGitContext(root)).toBeNull();

    // Before the first commit, new files are uncommitted changes.
    write('a.ts');
    expect(await resolveGitContext(root)).toEqual({ source: 'changes', files: ['a.ts'] });
  });

  it('returns workspace-relative paths when the workspace is a subfolder of the repository', async () => {
    git(root, 'init', '-q');
    write('outside.ts');
    write('ws/inside.ts');
    commit(root, 'init');
    const workspace = path.join(root, 'ws');
    expect(await resolveGitContext(workspace)).toEqual({ source: 'lastCommit', files: ['inside.ts'] });

    fs.appendFileSync(path.join(root, 'outside.ts'), 'x\n');
    fs.appendFileSync(path.join(root, 'ws/inside.ts'), 'x\n');
    write('ws/sub/new.ts');
    expect(sorted(await resolveGitContext(workspace))).toEqual({ source: 'changes', files: ['inside.ts', 'sub/new.ts'] });
  });
});

