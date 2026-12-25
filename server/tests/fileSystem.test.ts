import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTree, readFileContent, resolveWorkspacePath, validatePath, writeFileContent } from '../src/services/fileSystem';

let ws: string;

beforeEach(async () => {
  ws = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'iodine-ws-')));
  await fs.promises.mkdir(path.join(ws, 'client', 'src'), { recursive: true });
  await fs.promises.writeFile(path.join(ws, 'client', 'src', 'a.ts'), 'export const a = 1;\n');
});

afterEach(async () => {
  await fs.promises.rm(ws, { recursive: true, force: true });
});

describe('resolveWorkspacePath', () => {
  it('resolves relative paths against the workspace root, not the cwd', () => {
    expect(resolveWorkspacePath('client/src/a.ts', ws)).toBe(path.join(ws, 'client', 'src', 'a.ts'));
  });

  it('leaves absolute paths absolute (normalized)', () => {
    const abs = path.join(ws, 'client', '..', 'client', 'src', 'a.ts');
    expect(resolveWorkspacePath(abs, ws)).toBe(path.join(ws, 'client', 'src', 'a.ts'));
  });

  it('reads a workspace-relative file end to end', async () => {
    const abs = resolveWorkspacePath('client/src/a.ts', ws);
    await expect(readFileContent(abs, ws)).resolves.toBe('export const a = 1;\n');
  });

  it('still rejects relative paths that escape the workspace', async () => {
    const abs = resolveWorkspacePath('../outside.ts', ws);
    await expect(readFileContent(abs, ws)).rejects.toMatchObject({ code: 'OUTSIDE_ROOT' });
  });
});

describe('validatePath', () => {
  let outside: string;
  beforeEach(async () => {
    outside = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'iodine-outside-')));
    await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'secret');
  });
  afterEach(async () => {
    await fs.promises.rm(outside, { recursive: true, force: true });
    await fs.promises.rm(`${ws}-evil`, { recursive: true, force: true });
  });

  const outsideRoot = (target: string) => expect(() => validatePath(target, ws)).toThrow(
    expect.objectContaining({ code: 'OUTSIDE_ROOT' }),
  );

  it('allows the root, existing files, and new files under missing folders', () => {
    expect(() => validatePath(ws, ws)).not.toThrow();
    expect(() => validatePath(path.join(ws, 'client', 'src', 'a.ts'), ws)).not.toThrow();
    expect(() => validatePath(path.join(ws, 'new', 'deep', 'file.ts'), ws)).not.toThrow();
  });

  it('rejects a sibling folder whose name starts with the root name', async () => {
    await fs.promises.mkdir(`${ws}-evil`);
    outsideRoot(`${ws}-evil`);
    outsideRoot(path.join(`${ws}-evil`, 'x.ts'));
  });

  it('rejects ../ traversal, including traversal that only looks like it stays inside', () => {
    outsideRoot(path.join(ws, '..', 'outside.ts'));
    outsideRoot(`${ws}/client/../../${path.basename(ws)}-evil/x.ts`);
  });

  it('rejects a symlinked file and a symlinked folder pointing outside', async () => {
    await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(ws, 'file-link'));
    await fs.promises.symlink(outside, path.join(ws, 'dir-link'));
    outsideRoot(path.join(ws, 'file-link'));
    outsideRoot(path.join(ws, 'dir-link', 'secret.txt'));
    outsideRoot(path.join(ws, 'dir-link', 'not-yet', 'new.txt'));
  });

  it('allows a symlink that stays inside the workspace', async () => {
    await fs.promises.symlink(path.join(ws, 'client'), path.join(ws, 'client-link'));
    expect(() => validatePath(path.join(ws, 'client-link', 'src', 'a.ts'), ws)).not.toThrow();
  });

  it('accepts a root given through a symlinked path', async () => {
    const aliasDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'iodine-alias-'));
    const alias = path.join(aliasDir, 'ws');
    await fs.promises.symlink(ws, alias);
    try {
      expect(() => validatePath(path.join(alias, 'client', 'src', 'a.ts'), alias)).not.toThrow();
      expect(() => validatePath(path.join(alias, '..', 'other.ts'), alias)).toThrow();
    } finally {
      await fs.promises.rm(aliasDir, { recursive: true, force: true });
    }
  });

  it('keeps writes from escaping through a symlinked folder', async () => {
    await fs.promises.symlink(outside, path.join(ws, 'dir-link'));
    await expect(writeFileContent(path.join(ws, 'dir-link', 'pwned.txt'), 'x', ws))
      .rejects.toMatchObject({ code: 'OUTSIDE_ROOT' });
    expect(fs.existsSync(path.join(outside, 'pwned.txt'))).toBe(false);
  });
});

describe('buildTree', () => {
  it('skips ignored folders and lists folders before files', async () => {
    await fs.promises.mkdir(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
    await fs.promises.mkdir(path.join(ws, '.git'));
    await fs.promises.writeFile(path.join(ws, 'README.md'), '');

    const tree = await buildTree(ws);
    expect(tree.children?.map(child => child.name)).toEqual(['client', 'README.md']);
  });

  it('stops descending at maxDepth', async () => {
    const tree = await buildTree(ws, 0, 1);
    const client = tree.children?.find(child => child.name === 'client');
    expect(client?.children).toBeNull();
  });

  it('marks symlinks without following them', async () => {
    await fs.promises.symlink(path.join(ws, 'client'), path.join(ws, 'client-link'));
    const tree = await buildTree(ws);
    const link = tree.children?.find(child => child.name === 'client-link');
    expect(link).toMatchObject({ isSymlink: true, children: null });
  });
});
