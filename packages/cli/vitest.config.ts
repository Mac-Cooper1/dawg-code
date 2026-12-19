import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests run the command-line tool as a child process against a scripted model server.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Phase 6, milestone 18: nothing outside the temporary folder is ever stopped as what a watch
    // command left running (packages/engine/src/sandbox/marks.ts).
    env: { DAWG_TEST_STOP_WITHIN: realpathSync(tmpdir()) },
  },
});
