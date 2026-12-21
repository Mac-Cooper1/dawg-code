import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tool tests spawn real processes (shell commands, ripgrep) and wait on timeouts.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // `gc` for tests that measure what code keeps in memory, not garbage not yet collected
    // (the Bash tool's large-output test).
    execArgv: ["--expose-gc"],
    // What a search for a command's leftovers (src/sandbox/marks.ts) may stop in any test: nothing
    // that works outside the temporary folder. A test's engine makes it its own folder
    // (src/runtime/__fixtures__/harness.ts).
    env: { DAWG_TEST_STOP_WITHIN: realpathSync(tmpdir()) },
  },
});
