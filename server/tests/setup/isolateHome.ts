import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll } from 'vitest';

// Runs before each test file's imports. state.ts fixes ~/.iodine/workspace at import time and
// setRootPath/clearRootPath write and delete it, so every suite gets a throwaway home directory
// and the developer's real workspace, caches and approval rules are never touched.
if (!process.env.IODINE_TEST_REAL_HOME) {
  process.env.IODINE_TEST_REAL_HOME = os.homedir();
}

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-test-home-')));
process.env.HOME = home;
process.env.USERPROFILE = home;

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
