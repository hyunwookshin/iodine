import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GRAPH_FILE_LIMIT, focusedGraphTools, selectGraphScope } from '../src/services/graphScope';

let root: string;

function write(rel: string, content = 'x\n') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

/** `count` filler files under `dir`, named so they sort after the files a test cares about. */
function fill(dir: string, count: number) {
  for (let i = 0; i < count; i++) write(`${dir}/z${String(i).padStart(3, '0')}.ts`);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-graph-scope-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('selectGraphScope', () => {
  it('builds a full graph for small workspaces, with or without an open file', async () => {
    fill('src', 10);
    expect(await selectGraphScope(root, [])).toEqual({ kind: 'full' });
    expect(await selectGraphScope(root, [path.join(root, 'src/z000.ts')])).toEqual({ kind: 'full' });
  });

  it('refuses a large workspace when no workspace file is open', async () => {
    fill('src', GRAPH_FILE_LIMIT + 1);
    expect((await selectGraphScope(root, [])).kind).toBe('needs-file');
    expect((await selectGraphScope(root, ['/etc/passwd'])).kind).toBe('needs-file');
    expect((await selectGraphScope(root, [path.join(root, 'src')])).kind).toBe('needs-file');
    expect((await selectGraphScope(root, [path.join(root, 'src/missing.ts')])).kind).toBe('needs-file');
  });

  it('lists files breadth-first from the open file: its folder, then subfolders and parent, then further out', async () => {
    write('app/feature/anchor.ts');
    write('app/feature/sibling.ts');
    write('app/feature/deep/child.ts');
    write('app/parent.ts');
    write('app/other/cousin.ts');
    fill('far/away', GRAPH_FILE_LIMIT);

    const scope = await selectGraphScope(root, [path.join(root, 'app/feature/anchor.ts')]);
    expect(scope.kind).toBe('focused');
    if (scope.kind !== 'focused') return;
    const files = scope.files.map(f => f.split(path.sep).join('/'));
    expect(files.slice(0, 5)).toEqual([
      'app/feature/anchor.ts',
      'app/feature/sibling.ts',
      'app/feature/deep/child.ts',
      'app/parent.ts',
      'app/other/cousin.ts',
    ]);
    expect(files).toHaveLength(GRAPH_FILE_LIMIT);
    expect(new Set(files).size).toBe(files.length);
  });

  it('starts from several seed files, keeping them first in the order given', async () => {
    write('app/a/one.ts');
    write('app/a/sibling.ts');
    write('lib/b/two.ts');
    write('lib/b/near.ts');
    fill('far/away', GRAPH_FILE_LIMIT);

    const scope = await selectGraphScope(root, [path.join(root, 'lib/b/two.ts'), 'app/a/one.ts', 'missing.ts', 'lib/b/two.ts']);
    expect(scope.kind).toBe('focused');
    if (scope.kind !== 'focused') return;
    const files = scope.files.map(f => f.split(path.sep).join('/'));
    expect(scope.seeds.map(f => f.split(path.sep).join('/'))).toEqual(['lib/b/two.ts', 'app/a/one.ts']);
    expect(files.slice(0, 4)).toEqual(['lib/b/two.ts', 'app/a/one.ts', 'lib/b/near.ts', 'app/a/sibling.ts']);
  });

  it('skips binaries, OS clutter and lockfiles, which also do not count toward the limit', async () => {
    fill('src', GRAPH_FILE_LIMIT - 5);
    for (let i = 0; i < 20; i++) write(`assets/img${i}.png`);
    write('.DS_Store');
    write('package-lock.json');
    expect(await selectGraphScope(root, [])).toEqual({ kind: 'full' });

    fill('more', 10);
    const scope = await selectGraphScope(root, [path.join(root, 'src/z000.ts')]);
    expect(scope.kind).toBe('focused');
    if (scope.kind !== 'focused') return;
    expect(scope.files.some(f => /\.png$|\.DS_Store$|package-lock\.json$/.test(f))).toBe(false);
  });

  it('respects .gitignore inside a git repository', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    write('.gitignore', 'generated/\n*.log\n');
    fill('src', GRAPH_FILE_LIMIT - 5);
    fill('generated', 50);
    write('debug.log');
    expect(await selectGraphScope(root, [])).toEqual({ kind: 'full' });

    fill('more', 10);
    const scope = await selectGraphScope(root, [path.join(root, 'src/z000.ts')]);
    expect(scope.kind).toBe('focused');
    if (scope.kind !== 'focused') return;
    expect(scope.files.some(f => f.startsWith(`generated${path.sep}`) || f.endsWith('.log'))).toBe(false);
  });
});

describe('focusedGraphTools', () => {
  it('lets the model read only regular files in the focused list', async () => {
    write('src/anchor.ts', 'export const anchor = 1;\n');
    fill('src', GRAPH_FILE_LIMIT + 5);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-graph-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'src/aaa-link.ts'));

    try {
      const scope = await selectGraphScope(root, [path.join(root, 'src/anchor.ts')]);
      expect(scope.kind).toBe('focused');
      if (scope.kind !== 'focused') return;
      const tools = focusedGraphTools(scope);
      expect([...tools.allowedTools]).toEqual(['read_file']);

      const ok = await tools.onToolIntercept('read_file', { path: 'src/anchor.ts' });
      expect(ok.error).toBe(false);
      expect(ok.content).toContain('anchor = 1');

      const last = path.join(root, 'src', 'z' + String(GRAPH_FILE_LIMIT + 4).padStart(3, '0') + '.ts');
      expect((await tools.onToolIntercept('read_file', { path: last })).error).toBe(true);
      expect((await tools.onToolIntercept('read_file', { path: 'src/aaa-link.ts' })).error).toBe(true);
      expect((await tools.onToolIntercept('list_directory', { path: 'src' })).error).toBe(true);
      expect((await tools.onToolIntercept('read_file', { path: '../etc/passwd' })).error).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
