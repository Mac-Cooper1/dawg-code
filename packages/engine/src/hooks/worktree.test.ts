/**
 * A worktree made by WorktreeCreate hooks (hooks reference, "WorktreeCreate output"): the path
 * checks, and a real command hook making one for a subagent in place of git.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentWorktree, finishAgentWorktree } from "../agents/worktree.ts";
import { createTrustStore } from "../trust/store.ts";
import { SessionHooks } from "./session-hooks.ts";
import { checkedWorktreePath, hookWorktreePath } from "./worktree.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-wt-hook-")));
  roots.push(root);
  return root;
}

function gitRepo(dir: string): void {
  const run = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      stdio: "ignore",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  run("init", "-q", "-b", "main");
  run(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
}

describe("checkedWorktreePath", () => {
  it("resolves a relative path against where the hook ran, collapsing . and ..", async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, "wt", "one"), { recursive: true });
    await mkdir(path.join(root, "project"), { recursive: true });
    expect(await checkedWorktreePath("../wt/./one", path.join(root, "project"))).toBe(
      path.join(root, "wt", "one"),
    );
  });

  it("refuses an absolute path with . or .. segments, naming the segment", async () => {
    const root = await tempRoot();
    await expect(checkedWorktreePath(`${root}/wt/../other`, root)).rejects.toThrow(
      'has a ".." segment',
    );
    await expect(checkedWorktreePath(`${root}/./wt`, root)).rejects.toThrow('has a "." segment');
  });

  it("refuses a path through a symbolic link inside the repository, naming the link", async () => {
    const root = await tempRoot();
    const repo = path.join(root, "repo");
    await mkdir(path.join(root, "elsewhere", "wt"), { recursive: true });
    await mkdir(repo, { recursive: true });
    gitRepo(repo);
    await symlink(path.join(root, "elsewhere"), path.join(repo, "linked"));
    await expect(checkedWorktreePath(path.join(repo, "linked", "wt"), repo)).rejects.toThrow(
      `passes through the symbolic link ${path.join(repo, "linked")}`,
    );
    // Outside the repository a link is not the repository's to redirect.
    await symlink(path.join(root, "elsewhere"), path.join(root, "outside"));
    expect(await checkedWorktreePath(path.join(root, "outside", "wt"), repo)).toBe(
      path.join(root, "outside", "wt"),
    );
  });

  it("refuses a path that is not a directory", async () => {
    const root = await tempRoot();
    await writeFile(path.join(root, "file"), "x");
    await expect(checkedWorktreePath(path.join(root, "file"), root)).rejects.toThrow(
      "is not a directory dawg can enter",
    );
    await expect(checkedWorktreePath(path.join(root, "missing"), root)).rejects.toThrow(
      "is not a directory dawg can enter",
    );
  });

  // Round 5 (review): a hook's path names the folder later handed to WorktreeRemove, so a folder
  // that holds the person's files, the project or dawg's data is never accepted as a worktree.
  it("refuses the top of the file system, the home folder, the project, the data root and .git", async () => {
    const root = await tempRoot();
    const home = path.join(root, "home");
    const store = path.join(home, ".dawg");
    const project = path.join(home, "code", "project");
    for (const dir of [
      store,
      path.join(project, ".git", "objects"),
      path.join(project, ".worktrees", "x"),
    ]) {
      await mkdir(dir, { recursive: true });
    }
    const guard = { homeDir: home, projectDir: project, storeRoot: store };
    const refused = async (p: string, what: string) =>
      expect(checkedWorktreePath(p, project, guard)).rejects.toThrow(`is ${what}`);
    await refused("/", "the top of the file system");
    await refused(home, "the home folder or one of its parents");
    await refused(root, "the home folder or one of its parents");
    await refused(project, "the project folder or one of its parents");
    await refused(path.join(home, "code"), "the project folder or one of its parents");
    await refused(path.join(project, ".git"), "inside a .git folder");
    await refused(path.join(project, ".git", "objects"), "inside a .git folder");
    await refused(store, "dawg's data folder or one of its parents");
    // A folder of its own inside the project is what a worktree hook usually makes.
    expect(await checkedWorktreePath(".worktrees/x", project, guard)).toBe(
      path.join(project, ".worktrees", "x"),
    );
  });

  it("refuses a link that leads to the project, by where it leads", async () => {
    const root = await tempRoot();
    const project = path.join(root, "project");
    await mkdir(project, { recursive: true });
    await symlink(project, path.join(root, "alias"));
    await expect(
      checkedWorktreePath(path.join(root, "alias"), project, { homeDir: path.join(root, "home") }),
    ).rejects.toThrow("is the project folder or one of its parents");
  });
});

/** The hooks of a session in `project`, from the person's own settings (no consent needed). */
async function sessionHooks(home: string, project: string): Promise<SessionHooks> {
  const hooks = new SessionHooks({
    sessionId: "s1",
    cwd: project,
    projectDir: project,
    homeDir: home,
    transcriptPath: path.join(home, "s1.jsonl"),
    trust: createTrustStore({ storeRoot: path.join(home, "store"), homeDir: home }),
    env: () => ({}),
    mode: () => "default",
    emit: (() => {}) as never,
    queueNote: () => {},
    now: Date.now,
  });
  await hooks.reload();
  return hooks;
}

describe("a WorktreeCreate hook makes a subagent's worktree", () => {
  async function hooksWith(home: string, project: string, command: string): Promise<SessionHooks> {
    await mkdir(path.join(home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(home, ".dawg", "settings.json"),
      JSON.stringify({ hooks: { WorktreeCreate: [{ hooks: [{ type: "command", command }] }] } }),
    );
    return sessionHooks(home, project);
  }

  it("in place of git, with its name; the agent works there and the worktree is kept", async () => {
    const root = await tempRoot();
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    await mkdir(project, { recursive: true });
    const input = path.join(root, "input.json");
    // Not a git repository: with the hook, git is not needed.
    const hooks = await hooksWith(
      home,
      project,
      `cat > '${input}'; d='${root}/wt/agent-x'; mkdir -p "$d"; echo 'banner'; echo "$d"`,
    );
    const worktree = await createAgentWorktree(project, "agent-x", hooks);
    expect(worktree).toMatchObject({
      path: path.join(root, "wt", "agent-x"),
      cwd: path.join(root, "wt", "agent-x"),
      branch: "",
      byHook: true,
    });
    expect((await stat(worktree.path)).isDirectory()).toBe(true);
    const sent = JSON.parse(await readFile(input, "utf8"));
    expect(sent).toMatchObject({
      hook_event_name: "WorktreeCreate",
      name: "agent-x",
      cwd: project,
    });
    // Claude Code keeps a hook-made worktree when the agent ends, and runs no WorktreeRemove.
    expect(await finishAgentWorktree(worktree)).toMatchObject({ kept: true });
    expect((await stat(worktree.path)).isDirectory()).toBe(true);
  });

  it("a failing hook, or one that prints no usable path, fails the creation", async () => {
    const root = await tempRoot();
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    await mkdir(project, { recursive: true });
    const failing = await hooksWith(home, project, "echo 'no space left' >&2; exit 1");
    await expect(
      hookWorktreePath(failing, { cwd: project, name: "agent-y", turnId: null }),
    ).rejects.toThrow("did not make the worktree: Failed with exit code 1: no space left");
    const missing = await hooksWith(home, project, `echo '${root}/nowhere'`);
    await expect(createAgentWorktree(project, "agent-z", missing)).rejects.toThrow(
      "is not a directory dawg can enter",
    );
  });

  it("without WorktreeCreate hooks, git makes it as before", async () => {
    const root = await tempRoot();
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    await mkdir(project, { recursive: true });
    gitRepo(project);
    await mkdir(path.join(home, ".dawg"), { recursive: true });
    const hooks = await sessionHooks(home, project);
    expect(await hookWorktreePath(hooks, { cwd: project, name: "n", turnId: null })).toBeNull();
    const worktree = await createAgentWorktree(project, "agent-git", hooks);
    expect(worktree.branch).toBe("dawg/agent-git");
    expect(worktree.byHook).toBeUndefined();
    expect(await finishAgentWorktree(worktree)).toEqual({ kept: false, summary: "no changes" });
  });
});
