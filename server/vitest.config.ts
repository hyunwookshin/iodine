import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Several suites spawn real processes (fake claude/agy CLIs, git repositories). Under load,
    // running in parallel, they exceed Vitest's 5 s default without anything being wrong.
    testTimeout: 15_000,
    // Gives every test file a temporary HOME so nothing writes to the real ~/.iodine.
    setupFiles: ['tests/setup/isolateHome.ts'],
  },
});
