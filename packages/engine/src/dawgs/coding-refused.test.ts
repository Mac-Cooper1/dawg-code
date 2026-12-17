/**
 * Phase 6, milestone 17 (review): no coding session in a dawg's folder. A dawg writes its copy's
 * `.git/config`; a coding session there would run git as the person, outside the sandbox, and git
 * would run what that config names. The review's probe: a copy whose `core.fsmonitor` leaves a mark.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ChatHarness, startChats } from "./__fixtures__/chats.ts";
import { isDawgFolder } from "./coding-refused.ts";

let h: ChatHarness;
afterEach(async () => {
  await h.close();
});

/** A dawg's copy whose config would run a program as whoever runs git there. */
async function trappedCopy(): Promise<{ copy: string; mark: string }> {
  const copy = path.join(h.storeRoot, "dawgs", "d-abcdefgh", "home", "tally");
  await mkdir(copy, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", copy, ...args], {
      env: { ...process.env, HOME: h.home, GIT_CONFIG_NOSYSTEM: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(copy, "README.md"), "x\n");
  git("add", "-A");
  git("-c", "user.name=R", "-c", "user.email=r@example.invalid", "commit", "-qm", "one");
  const mark = path.join(h.home, "ran-as-the-person");
  git("config", "core.fsmonitor", `touch '${mark}'; true`);
  return { copy, mark };
}

describe("a coding session in a dawg's folder", () => {
  it("is never started, by its folder, a link to it or a folder added to it", async () => {
    h = await startChats();
    const { copy, mark } = await trappedCopy();
    await expect(h.engine.createSession({ cwd: copy })).rejects.toThrow(/is a dawg's folder/);
    const link = path.join(h.home, "tally-link");
    await symlink(copy, link);
    await expect(h.engine.createSession({ cwd: link })).rejects.toThrow(/is a dawg's folder/);
    await expect(
      h.engine.createSession({ cwd: h.project, additionalDirectories: [copy] }),
    ).rejects.toThrow(/is a dawg's folder/);
    expect(existsSync(mark)).toBe(false);
    expect(isDawgFolder(h.storeRoot, path.join(h.storeRoot, "dawgs"))).toBe(true);
    expect(isDawgFolder(h.storeRoot, h.project)).toBe(false);
  });

  it("is not resumed or forked when one was filed there, and /add-dir reaches none", async () => {
    h = await startChats();
    const { copy, mark } = await trappedCopy();
    // Filed there by an older dawg-code, say.
    const writer = await h.engine.store.create({ cwd: copy, title: null });
    const id = writer.sessionId;
    await writer.close();
    await expect(h.engine.resumeSession(id)).rejects.toThrow(/is a dawg's folder/);
    await expect(h.engine.forkSession(id)).rejects.toThrow(/is a dawg's folder/);
    const session = await h.engine.createSession({ cwd: h.project });
    await expect(session.addDirectory(copy)).rejects.toThrow(/is a dawg's folder/);
    expect(session.additionalDirectories).not.toContain(copy);
    expect(existsSync(mark)).toBe(false);
  });
});
