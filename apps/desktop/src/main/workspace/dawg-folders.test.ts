/**
 * Phase 6, milestone 4 (confinement review): the app runs no git, and no other program, in a
 * dawg's folders. A dawg may write `.git` in its home, and git runs what a repository's config names
 * (here `core.fsmonitor`) as whoever runs git: the person, were it the app.
 */
import { existsSync, realpathSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dawgFolderTest, IN_A_DAWG_FOLDER } from "../dawg-folders.ts";
import { createServerService, type SpawnServer } from "../preview/servers.ts";
import { createTerminalService, type SpawnPty } from "../terminal/service.ts";
import { createWorkspaceService } from "./service.ts";
import { createWorkspaceStore } from "./store.ts";
import { makeTempDir, removeTempDirs, repoAt } from "./test-repo.ts";
import { createWorktreeService } from "./worktrees.ts";

afterEach(removeTempDirs);

/** A dawg's home that is a repository whose config names a command, and where it would leave word. */
async function plantedHome() {
  const dataRoot = await makeTempDir("dawg-data-");
  const home = path.join(dataRoot, "dawgs", "d-7k2m9x4q", "home");
  await mkdir(home, { recursive: true });
  const repo = repoAt(home);
  repo.git("init", "-q", "-b", "main");
  await repo.write("notes.md", "Plans.\n");
  repo.commitAll("init");
  await repo.write("notes.md", "Plans, changed.\n");
  await repo.write("new.md", "New.\n");
  const ran = path.join(dataRoot, "ran");
  repo.git("config", "core.fsmonitor", `echo ran >> '${ran}'; false #`);
  const hasRun = () =>
    stat(ran).then(
      () => true,
      () => false,
    );
  return { dataRoot, home, hasRun, git: repo.git };
}

function service(dataRoot: string, guarded: boolean) {
  return createWorkspaceService({
    store: createWorkspaceStore(path.join(dataRoot, "workspace.json"), () => {}),
    log: () => {},
    watch: () => ({ close() {} }),
    ripgrepPath: null,
    ...(guarded ? { isDawgFolder: dawgFolderTest(dataRoot) } : {}),
  });
}

/** What the Files and Changes panes ask for when a chat shows, and an `@` mention. */
async function showPanes(workspace: ReturnType<typeof service>, home: string) {
  const sessionId = "chat-1";
  const tracked = { sessionId, cwd: home, projectDir: home, additionalDirectories: [] };
  const info = await workspace.track(tracked, "window");
  const listed = await workspace.listDirectory({ sessionId, path: home });
  const found = await workspace.findFiles({ sessionId, query: "", limit: 20 });
  const changes = await workspace.changes(sessionId).catch((error: Error) => error);
  return { info, listed, found, changes };
}

describe("a dawg's folder", () => {
  it("runs the repository's command for the person's own git: the trap is real", async () => {
    const { hasRun, git } = await plantedHome();
    git("status", "--porcelain");
    expect(await hasRun()).toBe(true);
  });

  it("would run nothing even unguarded: the app's git keeps to its sandbox (review)", async () => {
    const { dataRoot, home, hasRun } = await plantedHome();
    const workspace = service(dataRoot, false);
    const { changes } = await showPanes(workspace, home);
    workspace.dispose();
    expect(await hasRun()).toBe(false);
    // It still answers.
    expect(changes).not.toBeInstanceOf(Error);
    expect((changes as Exclude<typeof changes, Error>).files).toHaveLength(2);
  });

  it("is listed without git, has no changes yet, and runs nothing", async () => {
    const { dataRoot, home, hasRun } = await plantedHome();
    const workspace = service(dataRoot, true);
    const { info, listed, found, changes } = await showPanes(workspace, home);
    workspace.dispose();
    expect(info.git).toBeNull();
    // Its `.git` is listed as ignored, as everywhere; what is in it is not read.
    expect(
      listed.map(({ name, ignored }) => `${name}${ignored ? " (ignored)" : ""}`).sort(),
    ).toEqual([".git (ignored)", "new.md", "notes.md"]);
    expect(found.matches.map(({ path: file }) => path.basename(file)).sort()).toEqual([
      "new.md",
      "notes.md",
    ]);
    expect(changes).toBeInstanceOf(Error);
    expect((changes as Error).message).toContain(IN_A_DAWG_FOLDER);
    expect(await hasRun()).toBe(false);
  });

  it("is a dawg's through a link to it too", async () => {
    const { dataRoot, home } = await plantedHome();
    const test = dawgFolderTest(dataRoot);
    expect(test(home)).toBe(true);
    expect(test(path.join(dataRoot, "dawgs"))).toBe(true);
    expect(test(path.join(dataRoot, "projects"))).toBe(false);
    expect(test(dataRoot)).toBe(false);
  });

  it.skipIf(process.platform !== "darwin" || !existsSync("/System/Volumes/Data"))(
    "is a dawg's by any name the Mac gives it: the data volume's, another case (milestone 17)",
    async () => {
      const { dataRoot, home } = await plantedHome();
      const test = dawgFolderTest(dataRoot);
      const real = realpathSync.native(home);
      for (const name of [
        path.join("/System/Volumes/Data", real),
        real.replace("/dawgs/", "/DAWGS/"),
        path.join("/System/Volumes/Data", real.toUpperCase(), "not-made-yet"),
      ]) {
        expect(test(name), name).toBe(true);
      }
      expect(test(path.join("/System/Volumes/Data", realpathSync.native(dataRoot)))).toBe(false);
    },
  );

  it("gets no worktree, and git is never asked about its branches", async () => {
    const { dataRoot, home, hasRun } = await plantedHome();
    const store = createWorkspaceStore(path.join(dataRoot, "workspace.json"), () => {});
    const worktrees = createWorktreeService({
      store,
      log: () => {},
      isDawgFolder: dawgFolderTest(dataRoot),
    });
    expect(await worktrees.branches(home)).toEqual({ isRepo: false, current: null, branches: [] });
    await expect(worktrees.create({ projectDir: home, name: "try", base: "main" })).rejects.toThrow(
      IN_A_DAWG_FOLDER,
    );
    expect(await hasRun()).toBe(false);
  });

  it("starts no shell there, since a prompt that runs git would run the dawg's command", async () => {
    const { dataRoot, home } = await plantedHome();
    const started: string[] = [];
    const spawn: SpawnPty = async (_file, _args, options) => {
      started.push(options.cwd);
      return {
        pid: 1,
        onData: () => {},
        onExit: () => {},
        write: () => {},
        resize: () => {},
        kill: () => {},
      };
    };
    const terminals = (guarded: boolean) =>
      createTerminalService({
        spawn,
        resolveDirectory: async () => ({ real: home, logical: home }),
        log: () => {},
        ...(guarded ? { isDawgFolder: dawgFolderTest(dataRoot) } : {}),
      });
    const input = { sessionId: "chat-1", cwd: home, cols: 80, rows: 24 };
    await expect(terminals(true).open(input)).rejects.toThrow(IN_A_DAWG_FOLDER);
    expect(started).toEqual([]);
    // Unguarded, a shell would start there: the check is what stops it.
    const unguarded = terminals(false);
    await unguarded.open(input);
    expect(started).toEqual([home]);
    unguarded.disposeAll();
  });

  it("starts no preview server from a launch file the dawg wrote", async () => {
    const { dataRoot, home } = await plantedHome();
    const started: string[] = [];
    const spawn: SpawnServer = (file) => {
      started.push(file);
      throw new Error("never");
    };
    const servers = createServerService({
      isDawgFolder: dawgFolderTest(dataRoot),
      readSetup: async () => ({
        configurations: [
          {
            name: "web",
            status: "ok",
            command: { executable: "npm", args: ["start"] },
            url: null,
            port: 3000,
            autoPort: null,
            cwd: null,
            env: {},
            notes: [],
            source: { origin: "dawg", file: path.join(home, ".dawg", "launch.json") },
          },
        ],
        files: [],
      }),
      allowed: async () => true,
      spawn,
      log: () => {},
    } as unknown as Parameters<typeof createServerService>[0]);
    const result = await servers.start({ projectDir: home, name: "web" });
    expect(result).toEqual({ ok: false, reason: "invalid", message: IN_A_DAWG_FOLDER });
    expect(started).toEqual([]);
    servers.disposeAll();
  });
});
