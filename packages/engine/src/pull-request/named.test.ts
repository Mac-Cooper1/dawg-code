/**
 * A pull request named by its repository and number (Phase 6, milestone 18): gh and glab are pointed
 * at it by argument, run in a folder of dawg-code's own, and what they answer counts only when it is
 * that one. No test runs the real gh or glab, or reaches the network: they are a fake runner here,
 * and once a script in a temporary folder.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lookUpNamed, type NamedDeps } from "./named.ts";
import type { ProcessRun } from "./run.ts";

const WANTED = { host: "github.com", owner: "me", name: "tally", number: 12 };
const ANSWER = {
  number: 12,
  title: "Fix the split view",
  url: "https://github.com/me/tally/pull/12",
  state: "OPEN",
  statusCheckRollup: [
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
  ],
};
const MERGE = {
  iid: 12,
  project_id: 7,
  title: "Fix the split view",
  web_url: "https://gitlab.com/me/tally/-/merge_requests/12",
  state: "opened",
};

const done = (over: Partial<ProcessRun>): ProcessRun => ({
  exitCode: 0,
  stdout: "",
  stderr: "",
  stdoutBytes: 0,
  timedOut: false,
  overflow: false,
  aborted: false,
  startError: null,
  ...over,
});

/** gh and glab as they would answer, with what each was given. */
function fake(answers: Record<string, Partial<ProcessRun>>) {
  const calls: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const deps: NamedDeps = {
    cwd: "/data/dawgs",
    exclude: ["/data"],
    env: () => ({ HOME: "/nowhere", GH_REPO: "evil/evil", GITLAB_HOST: "evil.example" }),
    find: async (name) => (name in answers ? `/fake/${name}` : null),
    dirs: async () => ["/fake"],
    run: async (file, args, options) => {
      calls.push({ argv: [path.basename(file), ...args], cwd: options.cwd, env: options.env });
      return done(answers[path.basename(file)] ?? {});
    },
  };
  return { deps, calls };
}

let root: string | null = null;
afterEach(async () => {
  if (root !== null) await rm(root, { recursive: true, force: true });
  root = null;
});

describe("a named pull request", () => {
  it("is asked for by its repository and number, from dawg-code's own folder", async () => {
    const { deps, calls } = fake({ gh: { stdout: JSON.stringify(ANSWER) } });
    const answer = await lookUpNamed(WANTED, deps);
    expect(answer).toMatchObject({
      kind: "found",
      pullRequest: { number: 12, checks: [{ name: "test", status: "failing" }] },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv.slice(0, 5)).toEqual([
      "gh",
      "pr",
      "view",
      "12",
      "--repo=github.com/me/tally",
    ]);
    expect(calls[0]?.cwd).toBe("/data/dawgs");
    // Nothing in the environment names another repository, and no folder above is searched.
    expect(calls[0]?.env).not.toHaveProperty("GH_REPO");
    expect(calls[0]?.env.GIT_CEILING_DIRECTORIES).toBe("/data");
    expect(calls[0]?.env.PATH).toBe("/fake");
  });

  it.each([
    ["another repository", { url: "https://github.com/me/other/pull/12" }],
    ["another host", { url: "https://github.example/me/tally/pull/12" }],
    ["another number", { number: 13 }],
    ["no page", { url: "" }],
  ])("is not read from an answer about %s", async (_what, over) => {
    const { deps } = fake({ gh: { stdout: JSON.stringify({ ...ANSWER, ...over }) } });
    expect(await lookUpNamed(WANTED, deps)).toEqual({
      kind: "problem",
      why: "gh answered for another pull request, so it is not used.",
    });
  });

  it("says when gh is not signed in, and asks nobody to", async () => {
    const { deps, calls } = fake({
      gh: { exitCode: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login" },
      glab: { stdout: JSON.stringify(MERGE) },
    });
    const answer = await lookUpNamed(WANTED, deps);
    expect(answer).toEqual({ kind: "problem", why: "gh is not signed in to github.com." });
    // github.com is never glab's.
    expect(calls.map(({ argv }) => argv[0])).toEqual(["gh"]);
  });

  it("asks glab alone for gitlab.com, and after gh for a host gh does not know", async () => {
    const answered = { glab: { stdout: JSON.stringify(MERGE) } };
    const gitlab = fake({ ...answered, gh: {} });
    expect(await lookUpNamed({ ...WANTED, host: "gitlab.com" }, gitlab.deps)).toMatchObject({
      kind: "found",
      pullRequest: { number: 12 },
    });
    expect(gitlab.calls[0]?.argv).toEqual([
      "glab",
      "mr",
      "view",
      "12",
      "--repo=https://gitlab.com/me/tally",
      "--output",
      "json",
    ]);
    expect(gitlab.calls[0]?.env).not.toHaveProperty("GITLAB_HOST");

    const host = "git.example.com";
    const own = fake({
      gh: { exitCode: 4, stderr: "gh auth login" },
      glab: {
        stdout: JSON.stringify({
          ...MERGE,
          web_url: "https://git.example.com/me/tally/-/merge_requests/12",
        }),
      },
    });
    expect(await lookUpNamed({ ...WANTED, host }, own.deps)).toMatchObject({ kind: "found" });
    expect(own.calls.map(({ argv }) => argv[0]).slice(0, 2)).toEqual(["gh", "glab"]);
    // Whatever else glab is asked names the same host.
    for (const { argv } of own.calls.slice(2)) expect(argv).toContain(`--hostname=${host}`);
  });

  it.each([
    ["another project", { web_url: "https://gitlab.com/me/other/-/merge_requests/12" }],
    ["another number", { iid: 13 }],
  ])("is not read from glab's answer about %s", async (_what, over) => {
    const { deps } = fake({ glab: { stdout: JSON.stringify({ ...MERGE, ...over }) } });
    expect(await lookUpNamed({ ...WANTED, host: "gitlab.com" }, deps)).toEqual({
      kind: "problem",
      why: "glab answered for another merge request, so it is not used.",
    });
  });

  it("gives an enterprise token only to the host it was set for", async () => {
    const token = ["ghp", "_made", "up"].join("");
    const host = "git.example.com";
    for (const [set, given] of [
      [undefined, undefined],
      ["other.example.com", undefined],
      [host, token],
    ] as const) {
      const { deps, calls } = fake({ gh: { exitCode: 4, stderr: "gh auth login" } });
      const env = () => ({
        GH_ENTERPRISE_TOKEN: token,
        ...(set === undefined ? {} : { GH_HOST: set }),
      });
      await lookUpNamed({ ...WANTED, host }, { ...deps, env });
      expect(calls[0]?.env.GH_ENTERPRISE_TOKEN).toBe(given);
    }
  });

  it("runs nothing while the lookups are switched off", async () => {
    const { deps, calls } = fake({ gh: { stdout: JSON.stringify(ANSWER) } });
    const answer = await lookUpNamed(WANTED, { ...deps, trafficOff: async () => true });
    expect(answer).toMatchObject({ kind: "problem", off: true });
    expect(calls).toEqual([]);
  });

  it("never runs a gh found in the dawg's folders", async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-named-")));
    const data = path.join(root, "data");
    const planted = path.join(data, "dawgs", "d-00000000", "home", "bin");
    const tools = path.join(root, "tools");
    for (const [dir, says] of [
      [planted, "planted"],
      [tools, "gh"],
    ] as const) {
      await mkdir(dir, { recursive: true });
      const script = `#!/bin/sh\necho ${says} >> "${root}/ran"\npwd -P >> "${root}/ran"\necho '${JSON.stringify(ANSWER)}'\n`;
      await writeFile(path.join(dir, "gh"), script, { mode: 0o755 });
    }
    const answer = await lookUpNamed(WANTED, {
      cwd: path.join(data, "dawgs"),
      exclude: [data],
      env: () => ({ HOME: root as string, PATH: `${planted}:${tools}:/usr/bin:/bin` }),
    });
    expect(answer.kind).toBe("found");
    expect((await readFile(path.join(root, "ran"), "utf8")).split("\n")).toEqual([
      "gh",
      path.join(data, "dawgs"),
      "",
    ]);
  });
});
