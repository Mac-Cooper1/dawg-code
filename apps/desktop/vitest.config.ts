import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * Two projects:
 * - `node`: `*.test.ts` anywhere (reducer, store, mock engine, main-process logic, packaging).
 * - `dom`: `*.test.tsx` under `src/renderer` (components, in jsdom, in both themes).
 */
export default defineConfig({
  plugins: [react()],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["src/**/*.test.ts", "packaging/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "dom",
          environment: "jsdom",
          include: ["src/renderer/**/*.test.tsx"],
          setupFiles: ["src/renderer/test/setup.ts"],
          // Whole windows in jsdom are slow on a busy machine or CI's Intel runner; each wait has
          // its own limit in the setup file.
          testTimeout: 20_000,
        },
      },
    ],
  },
});
