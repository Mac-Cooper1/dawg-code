/**
 * Phase 6, milestone 4 (confinement review): nothing runs git in a dawg's folder outside the
 * sandbox. A dawg's sandboxed commands may write `.git` in its home, and git runs what a
 * repository's config names (`core.fsmonitor` here) as whoever runs git. Opening a chat gathers
 * the session's facts, git's among them for any other session: not for a dawg's.
 */
import { execFileSync } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Setup, setup } from "../host/__fixtures__/setup.ts";
import { gatherEnvironment } from "../runtime/environment.ts";
import { HOME_DIR } from "./folders.ts";

const REX = { name: "Rex", role: "Researcher", description: "Finds and reads sources." };

let s: Setup | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** A repository in `home` whose config names a command; whether it ran. */
async function plant(home: string, ran: string) {
  await mkdir(home, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: home,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: home },
    });
  git("init", "-q");
  await writeFile(path.join(home, "notes.md"), "Plans.\n");
  git("config", "core.fsmonitor", `echo ran >> '${ran}'; false #`);
  return () =>
    stat(ran).then(
      () => true,
      () => false,
    );
}

describe("a dawg's folder", () => {
  it("is where the session's facts would run the repository's command, were git asked", async () => {
    s = await setup();
    const home = path.join(s.root, "elsewhere");
    const hasRun = await plant(home, path.join(s.root, "ran"));
    await gatherEnvironment({ cwd: home, additionalDirectories: [], now: Date.now() });
    expect(await hasRun()).toBe(true);
  });

  it("gets no git when its chat opens, so the repository's command never runs", async () => {
    s = await setup({ engine: { environment: gatherEnvironment } });
    const { client } = await s.connect();
    const { dawg } = await client.request("dawg.create", REX);
    const home = path.join(s.storeRoot, "dawgs", dawg.id, HOME_DIR);
    const hasRun = await plant(home, path.join(s.root, "ran"));
    const { session } = await client.request("dawg.openChat", { dawgId: dawg.id });
    expect(session.dawg).toEqual({ id: dawg.id, main: true });
    expect(await hasRun()).toBe(false);
  });
});
