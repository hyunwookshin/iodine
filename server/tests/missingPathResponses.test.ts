import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { clearRootPath, rootPath, setRootPath } from '../src/state';

let workspacePath: string;
let previousRootPath: string | null;
let server: Server;
let baseUrl: string;

beforeEach(async () => {
  previousRootPath = rootPath;
  workspacePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'iodine-missing-path-'));
  setRootPath(workspacePath);
  server = createApp().listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/api`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await fs.promises.rm(workspacePath, { recursive: true, force: true });
  if (previousRootPath) setRootPath(previousRootPath);
  else clearRootPath();
});

describe('missing workspace paths', () => {
  it.each([
    ['/files/image', 'missing.png'],
    ['/files/pdf', 'missing.pdf'],
    ['/files', 'missing.txt'],
  ])('returns a JSON 404 for %s', async (route, filename) => {
    const url = `${baseUrl}${route}?path=${encodeURIComponent(path.join(workspacePath, filename))}`;
    const response = await fetch(url, { method: route === '/files' ? 'DELETE' : 'GET' });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'File not found' });
  });
});

describe('POST /files/exists', () => {
  async function exists(paths: unknown) {
    return fetch(`${baseUrl}/files/exists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
  }

  it('returns only regular files inside the workspace, once each', async () => {
    await fs.promises.mkdir(path.join(workspacePath, 'src'));
    await fs.promises.writeFile(path.join(workspacePath, 'src', 'a.ts'), '');
    const absolute = path.join(workspacePath, 'b.ts');
    await fs.promises.writeFile(absolute, '');

    const response = await exists(['src/a.ts', 'src/a.ts', absolute, 'src', 'missing.ts', '../outside.ts', '/etc/hosts', 7, '']);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ existing: ['src/a.ts', absolute] });
  });

  it('rejects a body without a paths array', async () => {
    const response = await exists('src/a.ts');
    expect(response.status).toBe(400);
  });

  it('rejects requests when no workspace is open', async () => {
    clearRootPath();
    const response = await exists([]);
    expect(response.status).toBe(400);
  });
});

describe('DELETE /files', () => {
  async function remove(target: string) {
    return fetch(`${baseUrl}/files?path=${encodeURIComponent(target)}`, { method: 'DELETE' });
  }

  let outside: string;
  beforeEach(async () => {
    outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'iodine-delete-outside-'));
    await fs.promises.writeFile(path.join(outside, 'victim.txt'), 'keep');
  });
  afterEach(async () => {
    await fs.promises.rm(outside, { recursive: true, force: true });
  });

  it.each([
    ['the absolute root', () => workspacePath],
    ['the relative root', () => '.'],
    ['the root with a trailing traversal', () => path.join(workspacePath, 'src', '..')],
  ])('refuses to delete %s', async (_label, target) => {
    await fs.promises.mkdir(path.join(workspacePath, 'src'));
    const response = await remove(target());
    expect(response.status).toBe(400);
    expect(fs.existsSync(path.join(workspacePath, 'src'))).toBe(true);
  });

  it('refuses a symlink that resolves to the workspace root', async () => {
    await fs.promises.symlink(workspacePath, path.join(workspacePath, 'self'));
    expect((await remove(path.join(workspacePath, 'self'))).status).toBe(400);
    expect(fs.existsSync(workspacePath)).toBe(true);
  });

  it('refuses a symlink pointing outside the workspace', async () => {
    await fs.promises.symlink(outside, path.join(workspacePath, 'link'));
    expect((await remove(path.join(workspacePath, 'link'))).status).toBe(400);
    expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf-8')).toBe('keep');
  });

  it('refuses relative traversal out of the workspace', async () => {
    const relative = path.relative(workspacePath, path.join(outside, 'victim.txt'));
    expect((await remove(relative)).status).toBe(400);
    expect(fs.existsSync(path.join(outside, 'victim.txt'))).toBe(true);
  });

  it('refuses a sibling folder that shares the root as a name prefix', async () => {
    const sibling = `${workspacePath}-evil`;
    await fs.promises.mkdir(sibling);
    try {
      expect((await remove(sibling)).status).toBe(400);
      expect(fs.existsSync(sibling)).toBe(true);
    } finally {
      await fs.promises.rm(sibling, { recursive: true, force: true });
    }
  });

  it('resolves relative paths against the workspace root, not the server cwd', async () => {
    await fs.promises.writeFile(path.join(workspacePath, 'rel.txt'), '');
    expect((await remove('rel.txt')).status).toBe(200);
    expect(fs.existsSync(path.join(workspacePath, 'rel.txt'))).toBe(false);
  });

  it('deletes a folder with its children', async () => {
    await fs.promises.mkdir(path.join(workspacePath, 'dir', 'nested'), { recursive: true });
    await fs.promises.writeFile(path.join(workspacePath, 'dir', 'nested', 'a.txt'), '');
    expect((await remove(path.join(workspacePath, 'dir'))).status).toBe(200);
    expect(fs.existsSync(path.join(workspacePath, 'dir'))).toBe(false);
  });

  it('requires a path and an open workspace', async () => {
    expect((await fetch(`${baseUrl}/files`, { method: 'DELETE' })).status).toBe(400);
    clearRootPath();
    expect((await remove('x.txt')).status).toBe(400);
  });
});

describe('workspace containment for file reads and writes', () => {
  let outside: string;
  beforeEach(async () => {
    outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'iodine-read-outside-'));
    await fs.promises.writeFile(path.join(outside, 'secret.png'), 'png-bytes');
    await fs.promises.writeFile(path.join(outside, 'secret.pdf'), 'pdf-bytes');
    await fs.promises.symlink(outside, path.join(workspacePath, 'link'));
  });
  afterEach(async () => {
    await fs.promises.rm(outside, { recursive: true, force: true });
  });

  it.each([
    ['/files/image', 'secret.png'],
    ['/files/pdf', 'secret.pdf'],
  ])('%s refuses a file reached through a symlink pointing outside', async (route, filename) => {
    const target = path.join(workspacePath, 'link', filename);
    const response = await fetch(`${baseUrl}${route}?path=${encodeURIComponent(target)}`);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain('bytes');
  });

  it.each([
    ['/files/image', 'secret.png'],
    ['/files/pdf', 'secret.pdf'],
  ])('%s refuses ../ traversal out of the workspace', async (route, filename) => {
    const target = `${workspacePath}/../${path.basename(outside)}/${filename}`;
    const response = await fetch(`${baseUrl}${route}?path=${encodeURIComponent(target)}`);
    expect(response.status).toBe(400);
  });

  it('GET /files/content refuses a symlink pointing outside and reads relative paths', async () => {
    await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'secret');
    const escaped = await fetch(`${baseUrl}/files/content?path=${encodeURIComponent('link/secret.txt')}`);
    expect(escaped.status).toBe(400);

    await fs.promises.mkdir(path.join(workspacePath, 'src'));
    await fs.promises.writeFile(path.join(workspacePath, 'src', 'a.ts'), 'export {};');
    const inside = await fetch(`${baseUrl}/files/content?path=${encodeURIComponent('src/a.ts')}`);
    expect(inside.status).toBe(200);
    expect(JSON.stringify(await inside.json())).toContain('export {};');
  });

  it.each([
    ['../ traversal', () => `${workspacePath}/../${path.basename(outside)}/written.txt`],
    ['a symlinked parent', () => path.join(workspacePath, 'link', 'written.txt')],
    ['a sibling sharing the root as a prefix', () => `${workspacePath}-evil/written.txt`],
  ])('PUT /files/content refuses %s', async (_label, target) => {
    const response = await fetch(`${baseUrl}/files/content`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: target(), content: 'pwned' }),
    });
    expect(response.status).toBe(400);
    expect(fs.existsSync(path.join(outside, 'written.txt'))).toBe(false);
    expect(fs.existsSync(`${workspacePath}-evil`)).toBe(false);
  });
});
