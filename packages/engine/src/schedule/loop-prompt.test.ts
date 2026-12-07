/** Round 6 review: reading loop.md never blocks, whatever sits at its path. */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAINTENANCE_PROMPT, readLoopPrompt } from "./loop-prompt.ts";

let root: string;
let project: string;
let home: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-loop-prompt-"));
  project = path.join(root, "project");
  home = path.join(root, "home");
  await mkdir(path.join(project, ".dawg"), { recursive: true });
  await mkdir(path.join(project, ".claude"), { recursive: true });
  await mkdir(home, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Resolves with `promise`'s value, or "blocked" when it takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "blocked"> {
  return Promise.race([promise, new Promise<"blocked">((r) => setTimeout(() => r("blocked"), ms))]);
}

describe("readLoopPrompt", () => {
  it.runIf(process.platform !== "win32")(
    "passes over a FIFO named loop.md without opening it (review: it hung the session)",
    async () => {
      execFileSync("mkfifo", [path.join(project, ".dawg", "loop.md")]);
      await writeFile(path.join(project, ".claude", "loop.md"), "Keep the build green.\n");
      const read = await within(readLoopPrompt(project, home), 2000);
      expect(read).toEqual({
        path: path.join(project, ".claude", "loop.md"),
        text: "Keep the build green.",
        truncated: false,
      });
    },
  );

  it("passes over a folder named loop.md, and falls back to dawg's own prompt", async () => {
    await mkdir(path.join(project, ".claude", "loop.md"));
    expect(await readLoopPrompt(project, home)).toEqual({
      path: null,
      text: MAINTENANCE_PROMPT,
      truncated: false,
    });
  });
});
