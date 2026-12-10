/**
 * Round 8: structured output's checker worker in the app. The engine's code is bundled into a
 * shared chunk, so the engine host names the worker's file itself: the build must make that file
 * beside the host, from the engine's worker script.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { outputCheckWorkerEntry } from "@dawg/engine";
import { describe, expect, it } from "vitest";
import config from "../../electron.vite.config.ts";
import { outputCheckWorkerPath } from "./real-engine.ts";

describe("the structured output checker's worker", () => {
  it("is built beside the engine host, from the engine's worker script", () => {
    const main = config as { main?: { build?: { rolldownOptions?: { input?: unknown } } } };
    const input = main.main?.build?.rolldownOptions?.input as Record<string, string>;
    const host = outputCheckWorkerPath("/app/out/main");
    expect(path.dirname(host)).toBe("/app/out/main");
    // The entry's name is the file's name in out/main.
    const name = path.basename(host, ".js");
    expect(Object.keys(input)).toContain(name);
    expect(Object.keys(input)).toContain("engine-host");
    const source = input[name] as string;
    expect(existsSync(source)).toBe(true);
    // The very script the engine runs from source.
    expect(source).toBe(outputCheckWorkerEntry());
  });
});
