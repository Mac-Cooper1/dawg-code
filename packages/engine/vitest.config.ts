import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tool tests spawn real processes (shell commands, ripgrep) and wait on timeouts.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // `gc` for tests that measure what code keeps in memory, not garbage not yet collected
    // (the Bash tool's large-output test).
    execArgv: ["--expose-gc"],
  },
});
