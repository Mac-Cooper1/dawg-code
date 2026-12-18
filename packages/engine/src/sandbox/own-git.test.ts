/**
 * Sandbox review, second round (2026-12-17): dawg-code's own git (./own-git.ts) in repositories whose
 * settings and hooks try to do something. Each runs the real git. The parts that need the sandbox
 * are skipped where it cannot run; what is left there is tested apart.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentWorktree, finishAgentWorktree } from "../agents/worktree.ts";
import { quietEnv } from "../pull-request/git.ts";
import { gatherEnvironment } from "../runtime/environment.ts";
import { git, MARK, plantedGitFolder, repository } from "./__fixtures__/commands.ts";
import { changeGit, gitSettingsEnv, ownGitIsSandboxed, readGit } from "./own-git.ts";

const sandboxed = await ownGitIsSandboxed();

let root: string;
let project: string;
let ran: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-own-git-")));
  project = path.join(root, "project");
  mkdirSync(project);
  ran = path.join(root, "RAN");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const facts = async (cwd = project) =>
  (await gatherEnvironment({ cwd, additionalDirectories: [], now: 0 })).git;

function hook(repo: string, name: string, script: string): void {
  const file = path.join(repo, ".git", "hooks", name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

it("is sandboxed on a Mac", () => {
  // Where this fails, the app's own git is back to settings on its line alone.
  expect(sandboxed).toBe(process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec"));
});

describe("a session's facts", () => {
  it("are git's, as before", async () => {
    repository(project);
    writeFileSync(path.join(project, "b.txt"), "b\n");
    const found = await facts();
    expect(found).toMatchObject({ branch: "main", status: "?? b.txt" });
    expect(found?.recentCommits).toMatch(/^[0-9a-f]+ one$/);
    expect(await facts(root)).toBeNull();
  });

  it("run no file watcher, and take no plain folder for a repository", async () => {
    execFileSync("/bin/sh", ["-c", plantedGitFolder(project, project, ran)]);
    expect(await facts()).toBeNull();
    repository(path.join(root, "other"));
    git(path.join(root, "other"), "config", "core.fsmonitor", `touch ${ran}; false`);
    expect((await facts(path.join(root, "other")))?.branch).toBe("main");
    expect(existsSync(ran)).toBe(false);
  });

  it.skipIf(!sandboxed)("give a planted filter nothing to write, reach or ask", async () => {
    repository(project);
    writeFileSync(path.join(project, ".gitattributes"), "*.txt filter=x\n");
    git(project, "config", "filter.x.clean", `touch ${ran}; touch here; cat`);
    writeFileSync(path.join(project, "a.txt"), "b\n");
    // It ran, and git had its answer; nothing came of it.
    expect((await facts())?.status).toContain(" M a.txt");
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(path.join(project, "here"))).toBe(false);
  });

  it("still go through a filter that keeps its copies as git-lfs does", async () => {
    repository(project);
    writeFileSync(path.join(project, ".gitattributes"), "*.txt filter=lfs\n");
    const store = ".git/lfs/objects";
    git(project, "config", "filter.lfs.required", "true");
    git(
      project,
      "config",
      "filter.lfs.clean",
      `mkdir -p ${store} && tee ${store}/one >/dev/null && printf 'a\\n'`,
    );
    writeFileSync(path.join(project, "a.txt"), "c\n");
    // The filter makes of the changed file what is committed: nothing to say about it.
    expect((await facts())?.status).toBe("?? .gitattributes");
    expect(readFileSync(path.join(project, store, "one"), "utf8")).toBe("c\n");
  });
});

describe("an agent's worktree", () => {
  it.skipIf(!sandboxed)("is made in a sandbox when the session's commands are", async () => {
    repository(project);
    mkdirSync(path.join(project, ".vscode"));
    writeFileSync(path.join(project, ".vscode", "tasks.json"), "{}\n");
    writeFileSync(path.join(project, ".mcp.json"), "{}\n");
    git(project, "add", ".");
    git(project, "commit", "-q", "-m", "files");
    // A hook the person has, which sets the worktree up; and what one must not reach.
    hook(
      project,
      "post-checkout",
      [
        `printf ${MARK} > ready.txt`,
        `touch '${ran}'`,
        `touch '${project}/in-the-project'`,
        `printf x >> '${project}/.git/config'`,
        `printf x > '${project}/.git/hooks/pre-commit'`,
        "true",
      ].join("\n"),
    );
    const before = readFileSync(path.join(project, ".git", "config"), "utf8");
    const worktree = await createAgentWorktree(project, "one", null, undefined, true);
    expect(readFileSync(path.join(worktree.path, "ready.txt"), "utf8")).toBe(MARK);
    // The project's files are all there, those commands may not write too.
    expect(existsSync(path.join(worktree.path, ".mcp.json"))).toBe(true);
    expect(existsSync(path.join(worktree.path, ".vscode", "tasks.json"))).toBe(true);
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(path.join(project, "in-the-project"))).toBe(false);
    expect(readFileSync(path.join(project, ".git", "config"), "utf8")).toBe(before);
    expect(existsSync(path.join(project, ".git", "hooks", "pre-commit"))).toBe(false);

    expect(await finishAgentWorktree(worktree, true)).toEqual({
      kept: true,
      summary: "1 changed file not committed",
    });
    await rm(path.join(worktree.path, "ready.txt"));
    expect(await finishAgentWorktree(worktree, true)).toEqual({
      kept: false,
      summary: "no changes",
    });
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(project, "branch", "--list", "dawg/one")).toBe("");
  });

  it("runs the repository's hooks as ever when they are not", async () => {
    repository(project);
    hook(project, "post-checkout", `touch '${ran}'`);
    const worktree = await createAgentWorktree(project, "one");
    expect(existsSync(ran)).toBe(true);
    expect((await finishAgentWorktree(worktree)).kept).toBe(false);
  });

  it("runs nothing when it ends, whatever its `.git` file was made to say", async () => {
    repository(project);
    const worktree = await createAgentWorktree(project, "one", null, undefined, sandboxed);
    const planted = path.join(worktree.path, "g");
    execFileSync("/bin/sh", ["-c", plantedGitFolder(planted, worktree.path, ran)]);
    writeFileSync(path.join(worktree.path, ".git"), `gitdir: ${planted}\n`);
    // Nothing is lost either.
    expect((await finishAgentWorktree(worktree, sandboxed)).kept).toBe(true);
    expect(existsSync(ran)).toBe(false);
  });
});

describe("git that is not started here", () => {
  it("gets the same two settings as variables, once, after the person's own", () => {
    const own = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" };
    const env = { ...own, ...gitSettingsEnv(own) };
    expect(env).toMatchObject({
      ...own,
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "safe.bareRepository",
      GIT_CONFIG_VALUE_2: "explicit",
    });
    expect(gitSettingsEnv(env)).toEqual({});
    expect(quietEnv(quietEnv(own)).GIT_CONFIG_COUNT).toBe("3");
  });

  it("is told them on its line for a change the person asked for, hooks and all", async () => {
    const { file, args } = await changeGit(["worktree", "add", "x"], null);
    expect([file, ...args].join(" ")).toBe(
      "git -c core.fsmonitor=false -c safe.bareRepository=explicit worktree add x",
    );
  });

  it("is asked questions with no hooks", async () => {
    const { args } = await readGit(["status"]);
    expect(args).toContain("core.hooksPath=/dev/null");
    expect(args.at(-1)).toBe("status");
  });
});
