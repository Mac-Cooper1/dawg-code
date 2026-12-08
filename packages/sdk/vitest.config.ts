import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests start the engine against a scripted model server, which takes a few seconds.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
