import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseUnifiedDiff, workingDiff } from '../src/services/workingDiff';

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-working-diff-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
const commit = (cwd: string) => { git(cwd, 'add', '-A'); git(cwd, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'c'); };
function write(rel: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

describe('parseUnifiedDiff', () => {
  it('parses files, statuses and numbered hunk lines', () => {
    const files = parseUnifiedDiff([
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1..2 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -2,3 +2,3 @@ function a() {',
      ' keep',
      '-old',
      '+new',
      ' tail',
      '\\ No newline at end of file',
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/old name.ts b/new name.ts',
      'similarity index 100%',
      'rename from old name.ts',
      'rename to new name.ts',
    ].join('\n'));
    expect(files.map(f => [f.path, f.status, f.additions, f.deletions])).toEqual([
      ['src/a.ts', 'modified', 1, 1],
      ['gone.ts', 'deleted', 0, 1],
      ['new name.ts', 'renamed', 0, 0],
    ]);
    expect(files[2].oldPath).toBe('old name.ts');
    expect(files[0].hunks[0]).toMatchObject({ oldStart: 2, newStart: 2, header: '@@ -2,3 +2,3 @@ function a() {' });
    expect(files[0].hunks[0].lines).toEqual([
      { type: 'context', text: 'keep', oldLine: 2, newLine: 2 },
      { type: 'del', text: 'old', oldLine: 3 },
      { type: 'add', text: 'new', newLine: 3 },
      { type: 'context', text: 'tail', oldLine: 4, newLine: 4 },
    ]);
  });
});

describe('workingDiff', () => {
  it('lists modified, staged, deleted, renamed and new files against HEAD, sorted by path', async () => {
    git(root, 'init', '-q');
    write('src/edit.ts', Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    write('src/staged.ts', 'a\n');
    write('src/delete.ts', 'x\n');
    write('src/move.ts', 'same content\nacross the rename\n');
    write('.gitignore', 'ignored/\n');
    commit(root);

    write('src/edit.ts', Array.from({ length: 20 }, (_, i) => (i === 9 ? 'changed 10' : `line ${i + 1}`)).join('\n') + '\n');
    write('src/staged.ts', 'b\n');
    git(root, 'add', 'src/staged.ts');
    fs.rmSync(path.join(root, 'src/delete.ts'));
    git(root, 'mv', 'src/move.ts', 'src/moved.ts');
    write('src/new.ts', 'one\ntwo\n');
    write('ignored/skip.ts', 'no\n');
    write('img.bin', Buffer.from([0, 1, 2, 3]));

    const diff = await workingDiff(root);
    expect(diff.repo).toBe(true);
    expect(diff.files.map(f => [f.path, f.status])).toEqual([
      ['img.bin', 'added'],
      ['src/delete.ts', 'deleted'],
      ['src/edit.ts', 'modified'],
      ['src/moved.ts', 'renamed'],
      ['src/new.ts', 'added'],
      ['src/staged.ts', 'modified'],
    ]);
    const byPath = Object.fromEntries(diff.files.map(f => [f.path, f]));
    expect(byPath['img.bin'].binary).toBe(true);
    expect(byPath['src/moved.ts'].oldPath).toBe('src/move.ts');
    // Only the hunk around line 10 is sent, with 3 lines of context each side.
    expect(byPath['src/edit.ts'].hunks).toHaveLength(1);
    expect(byPath['src/edit.ts'].hunks[0].lines.map(l => l.newLine ?? l.oldLine)).toEqual([7, 8, 9, 10, 10, 11, 12, 13]);
    expect(byPath['src/new.ts'].hunks[0].lines).toEqual([
      { type: 'add', text: 'one', newLine: 1, writer: 'external' },
      { type: 'add', text: 'two', newLine: 2, writer: 'external' },
    ]);
  });

  it('uses workspace-relative paths when the workspace is a subfolder of the repository', async () => {
    git(root, 'init', '-q');
    write('outside.ts', 'o\n');
    write('ws/in.ts', 'i\n');
    commit(root);
    write('outside.ts', 'changed\n');
    write('ws/in.ts', 'changed\n');
    write('ws/added.ts', 'a\n');
    const diff = await workingDiff(path.join(root, 'ws'));
    expect(diff.files.map(f => f.path)).toEqual(['added.ts', 'in.ts']);
  });

  it('reports no repository, and treats everything as new before the first commit', async () => {
    write('a.ts', 'a\n');
    expect(await workingDiff(root)).toEqual({ repo: false, files: [] });
    git(root, 'init', '-q');
    git(root, 'add', 'a.ts');
    write('b.ts', 'b\n');
    expect((await workingDiff(root)).files.map(f => [f.path, f.status])).toEqual([['a.ts', 'added'], ['b.ts', 'added']]);
  });
});
