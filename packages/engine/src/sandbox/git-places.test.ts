/** Where a repository's settings and hooks are found (./git-places.ts). No sandbox is needed. */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, repository } from "./__fixtures__/commands.ts";
import { GIT_SETTINGS, gitPlaces, NO_GIT } from "./git-places.ts";
import { protectedProfileRules } from "./profile-rules.ts";

let root: string;
let project: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-places-")));
  project = repository(path.join(root, "project"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const inRoot = (p: string) => p.startsWith(`${root}/`);
const settings = (folder: string) => GIT_SETTINGS.map((name) => path.join(folder, name));

describe("a repository's places", () => {
  it("are its git folder's, from any folder in it, and none outside one", async () => {
    const places = await gitPlaces(project, inRoot);
    expect(places.folders).toEqual([path.join(project, ".git")]);
    expect(places.readOnly.sort()).toEqual(settings(path.join(project, ".git")).sort());
    mkdirSync(path.join(project, "src"));
    const from = await gitPlaces(path.join(project, "src"), inRoot);
    expect({ ...from, readOnly: from.readOnly.sort() }).toEqual(places);
    expect(await gitPlaces(root, inRoot)).toEqual(NO_GIT);
  });

  it("are the same while a piece git needs is missing", async () => {
    git(project, "config", "core.hooksPath", "tools/hooks");
    const before = await gitPlaces(project, inRoot);
    rmSync(path.join(project, ".git", "HEAD"));
    const after = await gitPlaces(project, inRoot);
    expect(after.readOnly.sort()).toEqual(before.readOnly.sort());
    expect(after.readOnly).toContain(path.join(project, "tools", "hooks"));
  });

  it("are where a `.git` file leads, and what that shares", async () => {
    const worktree = path.join(root, "worktree");
    git(project, "worktree", "add", "-q", worktree);
    const shared = path.join(project, ".git");
    expect((await gitPlaces(worktree, inRoot)).folders).toEqual([
      path.join(shared, "worktrees", "worktree"),
      shared,
    ]);
    const apart = path.join(root, "apart");
    mkdirSync(apart);
    git(apart, "init", "-q", "--separate-git-dir", path.join(root, "elsewhere"));
    expect((await gitPlaces(apart, inRoot)).folders).toEqual([path.join(root, "elsewhere")]);
  });

  it("take in what its settings name in the project, and nothing outside", async () => {
    mkdirSync(path.join(project, "scripts"));
    writeFileSync(path.join(project, "scripts", "check.sh"), "");
    mkdirSync(path.join(project, ".git", "hooks"), { recursive: true });
    symlinkSync("../../scripts/check.sh", path.join(project, ".git", "hooks", "pre-push"));
    git(project, "config", "core.hooksPath", "tools/hooks");
    git(project, "config", "include.path", "../team.gitconfig");
    git(project, "config", "includeIf.onbranch:main.path", "../main.gitconfig");
    git(project, "config", "--add", "include.path", "/etc/dawg-test.gitconfig");
    mkdirSync(path.join(project, "src"));
    const { readOnly } = await gitPlaces(path.join(project, "src"), inRoot);
    const others = readOnly.filter((p) => !p.startsWith(path.join(project, ".git")));
    expect(others.map((p) => path.relative(project, p)).sort()).toEqual([
      "main.gitconfig",
      "scripts/check.sh",
      "team.gitconfig",
      "tools/hooks",
    ]);
    git(project, "config", "core.hooksPath", "~/hooks");
    expect((await gitPlaces(project, () => true)).readOnly).toContain(
      path.join(homedir(), "hooks"),
    );
  });

  it("name the folders submodules are in, however many there are", async () => {
    const modules = path.join(project, ".git", "modules");
    for (let i = 0; i < 120; i++) {
      const at = path.join(modules, "third_party", `lib${i}`);
      mkdirSync(path.join(at, "refs", "heads"), { recursive: true });
      writeFileSync(path.join(at, "HEAD"), "ref: refs/heads/main\n");
    }
    const places = await gitPlaces(project, inRoot);
    expect(places.holders).toEqual([modules, path.join(modules, "third_party")]);
    expect(places.closed).toEqual([]);
    // So the profile, which every command waits for, does not grow with them.
    const rules = protectedProfileRules(
      { folders: [{ dir: project, works: true, git: places }] },
      "m",
    );
    expect(rules.length).toBeLessThan(6_000);
    expect(rules).not.toContain("lib7");
  });

  it("close a folder of submodules too large to walk", async () => {
    const modules = path.join(project, ".git", "modules");
    for (let i = 0; i < 12; i++) mkdirSync(path.join(modules, `d${i}`), { recursive: true });
    expect((await gitPlaces(project, inRoot, 5)).closed).toEqual([modules]);
  });
});
