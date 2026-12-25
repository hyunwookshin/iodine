import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { clearRootPath, setRootPath } from '../src/state';

const realHome = process.env.IODINE_TEST_REAL_HOME!;
const realPersistFile = path.join(realHome, '.iodine', 'workspace');

function snapshot(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${fs.readFileSync(file, 'utf-8')}`;
  } catch {
    return null;
  }
}

afterEach(() => clearRootPath());

describe('test HOME isolation', () => {
  it('runs every suite with a temporary home directory', () => {
    expect(realHome).toBeTruthy();
    expect(os.homedir()).not.toBe(realHome);
    expect(os.homedir().startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
  });

  it('persists the workspace under the temporary home and leaves the real one alone', () => {
    const before = snapshot(realPersistFile);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-home-isolation-'));
    try {
      setRootPath(workspace);
      expect(fs.readFileSync(path.join(os.homedir(), '.iodine', 'workspace'), 'utf-8')).toBe(workspace);
      clearRootPath();
      expect(fs.existsSync(path.join(os.homedir(), '.iodine', 'workspace'))).toBe(false);
      expect(snapshot(realPersistFile)).toBe(before);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
