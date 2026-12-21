/**
 * Phase 6, milestone 17 (review): `dawg` refuses to work in a dawg's folder. A dawg writes its
 * copy's `.git/config`, and a coding session there would run git as the person, outside its
 * sandbox. The review's probe: a copy whose `core.fsmonitor` leaves a mark.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

async function trappedCopy(harness: Harness): Promise<{ copy: string; mark: string }> {
  const copy = path.join(harness.dawgHome, "dawgs", "d-abcdefgh", "home", "tally");
  await mkdir(copy, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", copy, ...args], {
      env: { ...process.env, HOME: harness.home, GIT_CONFIG_NOSYSTEM: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(copy, "README.md"), "x\n");
  git("add", "-A");
  git("-c", "user.name=R", "-c", "user.email=r@example.invalid", "commit", "-qm", "one");
  const mark = path.join(harness.home, "ran-as-the-person");
  git("config", "core.fsmonitor", `touch '${mark}'; true`);
  return { copy, mark };
}

describe("dawg in a dawg's folder", () => {
  it("starts no session there, nor reaches one with --add-dir, and runs no git there", async () => {
    h = await startHarness({ script: [text("Never.")] });
    const { copy, mark } = await trappedCopy(h);
    const endpoint = ["--endpoint", h.mock.baseUrl];
    const there = await h.run(["-p", "hi", ...endpoint], { cwd: copy });
    expect(there.code).not.toBe(EXIT.ok);
    expect(there.stderr).toContain("is a dawg's folder");
    const added = await h.run(["-p", "hi", "--add-dir", copy, ...endpoint]);
    expect(added.code).not.toBe(EXIT.ok);
    expect(added.stderr).toContain("is a dawg's folder");
    expect(h.mock.chatRequests).toHaveLength(0);
    expect(existsSync(mark)).toBe(false);
  });
});
