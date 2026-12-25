import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearRootPath, setRootPath } from '../src/state';
import { startApiServer, type ApiServer } from './helpers/apiServer';

// Not realpath'd on purpose: on macOS the tmpdir is behind a /var → /private/var symlink, so the
// routes must compare against the real root rather than the path they were given.
let sandbox: string;
let workspace: string;
let outside: string;
let api: ApiServer;

beforeEach(async () => {
  sandbox = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'iodine-create-'));
  workspace = path.join(sandbox, 'ws');
  outside = path.join(sandbox, 'outside');
  await fs.promises.mkdir(workspace);
  await fs.promises.mkdir(outside);
  await fs.promises.symlink(outside, path.join(workspace, 'link'));
  setRootPath(workspace);
  api = await startApiServer();
});

afterEach(async () => {
  await api.close();
  clearRootPath();
  await fs.promises.rm(sandbox, { recursive: true, force: true });
});

const create = (body: unknown) => api.request('POST', '/files/create', body);
const rename = (body: unknown) => api.request('POST', '/files/rename', body);

describe('POST /files/create', () => {
  it.each([
    ['a parent traversal', '../escaped.txt'],
    ['a sibling folder sharing the root as a prefix', '../ws-evil/x.txt'],
    ['an absolute path outside the workspace', () => path.join(outside, 'abs.txt')],
    ['a symlinked parent pointing outside', 'link/x.txt'],
    ['a new folder under a symlinked parent', 'link/nested/deeper.txt'],
  ])('refuses %s', async (_label, target) => {
    const filePath = typeof target === 'function' ? target() : target;
    const response = await create({ path: filePath, type: 'file' });
    expect(response.status).toBe(400);
    expect(await fs.promises.readdir(outside)).toEqual([]);
    expect(fs.existsSync(path.join(sandbox, 'escaped.txt'))).toBe(false);
    expect(fs.existsSync(path.join(sandbox, 'ws-evil'))).toBe(false);
  });

  it('refuses the workspace root itself', async () => {
    expect((await create({ path: '.', type: 'directory' })).status).toBe(400);
  });

  it('creates an empty file and its missing parent folders', async () => {
    const response = await create({ path: 'a/b/c.txt', type: 'file' });
    expect(response.status).toBe(200);
    await expect(fs.promises.readFile(path.join(workspace, 'a', 'b', 'c.txt'), 'utf-8')).resolves.toBe('');
  });

  it('creates a folder from an absolute path inside the workspace', async () => {
    const response = await create({ path: path.join(workspace, 'dir'), type: 'directory' });
    expect(response.status).toBe(200);
    expect(fs.statSync(path.join(workspace, 'dir')).isDirectory()).toBe(true);
  });

  it('never overwrites an existing file', async () => {
    await fs.promises.writeFile(path.join(workspace, 'keep.txt'), 'original');
    const response = await create({ path: 'keep.txt', type: 'file' });
    expect(response.status).toBe(409);
    await expect(fs.promises.readFile(path.join(workspace, 'keep.txt'), 'utf-8')).resolves.toBe('original');
  });

  it.each([
    [{ path: 'x.txt', type: 'bogus' }],
    [{ type: 'file' }],
  ])('rejects an invalid body %j', async body => {
    expect((await create(body)).status).toBe(400);
  });

  it('rejects requests when no workspace is open', async () => {
    clearRootPath();
    expect((await create({ path: 'x.txt', type: 'file' })).status).toBe(400);
  });
});

describe('POST /files/rename', () => {
  beforeEach(async () => {
    await fs.promises.writeFile(path.join(workspace, 'old.txt'), 'content');
  });

  it.each(['../../evil.txt', '../evil.txt', 'sub/evil.txt', 'sub\\evil.txt', '..', '.'])(
    'refuses newName %j',
    async newName => {
      const response = await rename({ oldPath: 'old.txt', newName });
      expect(response.status).toBe(400);
      expect(fs.existsSync(path.join(workspace, 'old.txt'))).toBe(true);
    },
  );

  it('refuses renaming through a symlink that points outside', async () => {
    await fs.promises.writeFile(path.join(outside, 'target.txt'), 'outside');
    const response = await rename({ oldPath: 'link/target.txt', newName: 'moved.txt' });
    expect(response.status).toBe(400);
    expect(await fs.promises.readdir(outside)).toEqual(['target.txt']);
  });

  it('refuses renaming a symlink whose target is outside', async () => {
    const response = await rename({ oldPath: 'link', newName: 'renamed-link' });
    expect(response.status).toBe(400);
    expect(fs.lstatSync(path.join(workspace, 'link')).isSymbolicLink()).toBe(true);
  });

  it('refuses a source outside the workspace', async () => {
    await fs.promises.writeFile(path.join(sandbox, 'victim.txt'), 'x');
    const response = await rename({ oldPath: '../victim.txt', newName: 'stolen.txt' });
    expect(response.status).toBe(400);
    expect(fs.existsSync(path.join(sandbox, 'victim.txt'))).toBe(true);
  });

  it('refuses renaming the workspace root', async () => {
    expect((await rename({ oldPath: workspace, newName: 'ws2' })).status).toBe(400);
    expect(fs.existsSync(workspace)).toBe(true);
  });

  it('returns 404 for a missing source', async () => {
    expect((await rename({ oldPath: 'missing.txt', newName: 'x.txt' })).status).toBe(404);
  });

  it('returns 409 when the new name is taken', async () => {
    await fs.promises.writeFile(path.join(workspace, 'taken.txt'), 'other');
    const response = await rename({ oldPath: 'old.txt', newName: 'taken.txt' });
    expect(response.status).toBe(409);
    await expect(fs.promises.readFile(path.join(workspace, 'taken.txt'), 'utf-8')).resolves.toBe('other');
  });

  it('renames inside the same folder and returns the new path', async () => {
    const response = await rename({ oldPath: 'old.txt', newName: 'new.txt' });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, newPath: path.join(workspace, 'new.txt') });
    expect(fs.existsSync(path.join(workspace, 'old.txt'))).toBe(false);
    await expect(fs.promises.readFile(path.join(workspace, 'new.txt'), 'utf-8')).resolves.toBe('content');
  });

  it('rejects a body without oldPath or newName', async () => {
    expect((await rename({ oldPath: 'old.txt' })).status).toBe(400);
  });
});
