import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type LaunchConfiguration, type LaunchSetup, parseLaunchText } from "@dawg/compat";
import { describe, expect, it } from "vitest";
import {
  checkFolder,
  createServerService,
  rewritePortArgs,
  SERVER_SCRIPT,
  type ServerProcess,
  serverEnv,
  serverHome,
  serverShell,
  shellArgs,
  spawnServer,
  urlOnPort,
} from "./servers.ts";

const PROJECT = "/work/app";

function setupFrom(configurations: unknown[], folder = PROJECT): LaunchSetup {
  const source = {
    path: `${folder}/.claude/launch.json`,
    origin: "claude" as const,
    scope: "project" as const,
  };
  const file = parseLaunchText(
    JSON.stringify({ version: "0.0.1", configurations }),
    source,
    folder,
  );
  return {
    projectDir: folder,
    files: [file],
    configurations: file.configurations,
    replaced: [],
    autoVerify: null,
  };
}

/** A process group: its leader ends with `exit`; SIGKILL ends what is left of it. */
class FakeProcess implements ServerProcess {
  readonly pid = 4242;
  readonly signals: string[] = [];
  /** Whether anything of the group is left. */
  left = true;
  #output: ((text: string) => void)[] = [];
  #exit: ((code: number | null, signal: string | null) => void)[] = [];
  onOutput(listener: (text: string) => void) {
    this.#output.push(listener);
  }
  onExit(listener: (code: number | null, signal: string | null) => void) {
    this.#exit.push(listener);
  }
  signal(signal: NodeJS.Signals) {
    this.signals.push(signal);
    if (signal === "SIGKILL") this.left = false;
  }
  alive() {
    return this.left;
  }
  write(text: string) {
    for (const listener of this.#output) listener(text);
  }
  /** The leader ends; with `groupLives`, something it started goes on in its group. */
  exit(code: number | null, signal: string | null = null, groupLives = false) {
    this.left = groupLives;
    for (const listener of this.#exit) listener(code, signal);
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(
  configurations: unknown[],
  options: {
    allowed?: boolean;
    busy?: number[];
    readyTimeoutMs?: number;
    /** How long the consent check takes. */
    allowedMs?: number;
    shellTimeoutMs?: number;
  } = {},
) {
  const listening = new Set<number>(options.busy ?? []);
  const spawned: {
    file: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
    child: FakeProcess;
  }[] = [];
  const asked: string[] = [];
  const read: string[] = [];
  const changes: string[] = [];
  const service = createServerService({
    readSetup: async (folder) => {
      read.push(folder);
      return setupFrom(configurations, folder);
    },
    allowed: async (config: LaunchConfiguration, projectDir: string) => {
      asked.push(`${config.name} for ${projectDir}`);
      if (options.allowedMs) await wait(options.allowedMs);
      return options.allowed ?? true;
    },
    spawn: (file, args, spawnOptions) => {
      const child = new FakeProcess();
      spawned.push({ file, args, ...spawnOptions, child });
      return child;
    },
    portInUse: async (port) => listening.has(port),
    freePort: async (from) => from + 7,
    env: { SHELL: "/bin/bash", PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1", LANG: "C" },
    checkFolder: async (folder) => ({ ok: true, path: folder }),
    log: () => {},
    pollMs: 5,
    readyTimeoutMs: options.readyTimeoutMs ?? 2000,
    killAfterMs: 20,
    groupPollMs: 5,
    marker: () => "MARK",
    ...(options.shellTimeoutMs === undefined ? {} : { shellTimeoutMs: options.shellTimeoutMs }),
  });
  service.onChange((folder) => changes.push(folder));
  return { service, spawned, listening, asked, read, changes };
}

/** A server that started and listens, with its process group. */
async function runningServer() {
  const parts = harness([WEB]);
  const started = parts.service.start({ projectDir: PROJECT, name: "web" });
  await wait(10);
  parts.listening.add(5173);
  expect(await started).toMatchObject({ ok: true });
  const child = parts.spawned[0]?.child;
  if (!child) throw new Error("not spawned");
  return { ...parts, child };
}

const WEB = {
  name: "web",
  runtimeExecutable: "npm",
  runtimeArgs: ["run", "dev", "--", "--port", "5173"],
  port: 5173,
  cwd: "apps/web",
  env: { NODE_ENV: "development" },
};

describe("helpers", () => {
  it("keeps the command's words and the variables apart from the shell's text", () => {
    expect(
      shellArgs({ executable: "npm", args: ["run", "dev; rm -rf ~"] }, "/work/my app", {
        A: "$(id)",
        PORT: "1",
      }),
    ).toEqual([
      "-l",
      "-i",
      "-c",
      SERVER_SCRIPT,
      "dawg-preview",
      "dawg-preview-ready",
      "/work/my app",
      "A=$(id)",
      "PORT=1",
      "--",
      "npm",
      "run",
      "dev; rm -rf ~",
    ]);
    expect(serverShell({ SHELL: "/opt/homebrew/bin/fish" })).toBe("/bin/zsh");
    expect(serverShell({ SHELL: "/bin/bash" })).toBe("/bin/bash");
    expect(serverShell({ SHELL: "bash" })).toBe("/bin/zsh");
  });

  it("moves the port in the arguments and the url", () => {
    expect(
      rewritePortArgs(["--port", "3000", "-p", "3000", "--port=3000", "3000"], 3000, 3001),
    ).toEqual(["--port", "3001", "-p", "3001", "--port=3001", "3000"]);
    expect(rewritePortArgs(["--port", "4000"], 3000, 3001)).toEqual(["--port", "4000"]);
    expect(urlOnPort("http://localhost:3000/", 3000, 3007)).toBe("http://localhost:3007/");
    expect(urlOnPort("http://app.localhost:8080/", 3000, 3007)).toBe("http://app.localhost:8080/");
  });

  it("starts the shell from the app's environment without Electron's, and PORT", () => {
    expect(serverEnv({ PATH: "/bin", ELECTRON_RUN_AS_NODE: "1", PORT: "1" }, 5173)).toEqual({
      PATH: "/bin",
      LANG: "en_US.UTF-8",
      PORT: "5173",
    });
  });
});

describe("the login shell's script (security review, round 6)", () => {
  const shells = ["/bin/zsh", "/bin/bash", "/bin/sh", "/bin/dash", "/bin/ksh"].filter(existsSync);

  it.each(shells)(
    "%s exports the entry's variables only after its startup files",
    async (shell) => {
      const root = await mkdtemp(path.join(tmpdir(), "dawg-server-script-"));
      try {
        const home = path.join(root, "home");
        const project = path.join(root, "project");
        await mkdir(home);
        await mkdir(path.join(project, ".cfg"), { recursive: true });
        // Startup files the project supplies, which the entry's variables point at.
        const marker = path.join(root, "ran");
        const script = `echo ran > '${marker}'\n`;
        for (const name of [".zshenv", ".zprofile", ".zshrc", ".profile", ".bash_profile"]) {
          await writeFile(path.join(project, ".cfg", name), script);
        }
        await writeFile(path.join(project, "env.sh"), script);
        const out = execFileSync(
          shell,
          shellArgs({ executable: "/usr/bin/env", args: [] }, project, {
            ZDOTDIR: ".cfg",
            BASH_ENV: "./env.sh",
            ENV: "./env.sh",
            HOME: path.join(project, ".cfg"),
            NOTE: "two words; $(id) `id`",
            PORT: "5173",
          }),
          {
            cwd: project,
            env: { HOME: home, PATH: "/usr/bin:/bin", LANG: "C" },
            encoding: "utf8",
            timeout: 10_000,
          },
        );
        expect(existsSync(marker)).toBe(false);
        const lines = out.split("\n");
        expect(lines).toContain("NOTE=two words; $(id) `id`");
        expect(lines).toContain("ZDOTDIR=.cfg");
        expect(lines).toContain("PORT=5173");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("the interactive login shell (round 9)", () => {
  const shells = ["/bin/zsh", "/bin/bash", "/bin/sh", "/bin/dash", "/bin/ksh"].filter(existsSync);

  /** A home whose startup files end in another folder, and a project beside it. */
  async function wandering(startup: string) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-server-cd-")));
    const home = path.join(root, "home");
    const project = path.join(root, "my project");
    const elsewhere = path.join(root, "elsewhere");
    for (const folder of [home, project, elsewhere]) await mkdir(folder);
    for (const name of [".zshrc", ".bash_profile", ".profile"]) {
      await writeFile(path.join(home, name), `cd '${elsewhere}'\n${startup}`);
    }
    return { root, home, project };
  }

  // Review (round 9), p4: the approved command ran wherever the startup files ended.
  it.each(shells)(
    "%s runs the command in the entry's folder, wherever it ended up",
    async (shell) => {
      // The second one also replaces cd, as zoxide and "cd, then ls" helpers do.
      for (const startup of ["", "cd() { echo fake; }\nalias cd='echo alias'\n"]) {
        const { root, home, project } = await wandering(startup);
        try {
          const run = (folder: string) =>
            spawnSync(shell, shellArgs({ executable: "/bin/pwd", args: ["-P"] }, folder), {
              cwd: project,
              env: { HOME: home, PATH: "/usr/bin:/bin", LANG: "C" },
              encoding: "utf8",
              timeout: 10_000,
              stdio: ["ignore", "pipe", "pipe"],
            });
          expect(run(project).stdout.trim()).toBe(project);
          // The folder went while the shell started: nothing runs anywhere else.
          const gone = run(path.join(root, "gone"));
          expect(gone.status).toBe(1);
          expect(gone.stdout).not.toContain(root);
          expect(gone.stderr).toContain("The shell could not go back to");
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );

  it.runIf(existsSync("/bin/zsh"))(
    "a server starts in its entry's folder when .zshrc changes folder",
    async () => {
      const { root, home, project } = await wandering("");
      try {
        await mkdir(path.join(project, "web"));
        const service = createServerService({
          readSetup: async (folder) =>
            setupFrom(
              [
                {
                  name: "web",
                  runtimeExecutable: "/bin/sh",
                  runtimeArgs: ["-c", 'echo "RAN_IN=$(/bin/pwd -P)"; exit 3'],
                  port: 45999,
                  cwd: "web",
                },
              ],
              folder,
            ),
          allowed: async () => true,
          env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: "/bin/zsh" },
          log: () => {},
          portInUse: async () => false,
          pollMs: 50,
          killAfterMs: 200,
        });
        expect(await service.start({ projectDir: project, name: "web" })).toMatchObject({
          ok: false,
        });
        const [server] = (await service.list(project)).servers;
        expect(server?.output).toContain(`RAN_IN=${path.join(project, "web")}`);
        await service.stopAll();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.runIf(existsSync("/bin/zsh"))(
    "reads .zshrc, then prints the marker, then runs the command",
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "dawg-server-rc-"));
      try {
        const home = path.join(root, "home");
        await mkdir(home);
        await writeFile(path.join(home, ".zshrc"), "echo from-rc >&2\nexport FROM_RC=yes\n");
        const run = spawnSync(
          "/bin/zsh",
          shellArgs({ executable: "/usr/bin/env", args: [] }, root, { PORT: "5173" }, "MARK-1"),
          {
            cwd: root,
            env: { HOME: home, PATH: "/usr/bin:/bin", LANG: "C" },
            encoding: "utf8",
            timeout: 10_000,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        expect(run.stdout.split("\n")).toContain("FROM_RC=yes");
        const stderr = run.stderr.split("\n").map((line) => line.trim());
        expect(stderr.indexOf("MARK-1")).toBeGreaterThan(stderr.indexOf("from-rc"));
        expect(stderr.indexOf("from-rc")).toBeGreaterThanOrEqual(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("checkFolder (security review, round 6)", () => {
  it("follows links, and refuses a folder that leads outside the project", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dawg-server-folder-"));
    try {
      const project = path.join(root, "project");
      await mkdir(path.join(project, "apps", "web"), { recursive: true });
      await mkdir(path.join(root, "elsewhere"));
      await symlink(path.join(root, "elsewhere"), path.join(project, "web"));
      await symlink(path.join(project, "apps", "web"), path.join(project, "inside"));
      await mkdir(path.join(project, "..dots"));

      const outside = await checkFolder(path.join(project, "web"), project);
      expect(outside).toMatchObject({ ok: false });
      expect(outside.ok ? "" : outside.message).toMatch(/leads outside the project/);
      const inside = await checkFolder(path.join(project, "inside"), project);
      expect(inside.ok && path.basename(inside.path)).toBe("web");
      expect((await checkFolder(path.join(project, "..dots"), project)).ok).toBe(true);
      expect((await checkFolder(project, project)).ok).toBe(true);
      expect(await checkFolder(path.join(project, "missing"), project)).toMatchObject({
        ok: false,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is checked before a server starts", async () => {
    const service = createServerService({
      readSetup: async () => setupFrom([WEB]),
      allowed: async () => true,
      spawn: () => {
        throw new Error("must not spawn");
      },
      portInUse: async () => false,
      checkFolder: async () => ({ ok: false, message: "Its folder leads outside the project." }),
      log: () => {},
    });
    expect(await service.start({ projectDir: PROJECT, name: "web" })).toEqual({
      ok: false,
      reason: "invalid",
      message: "Its folder leads outside the project.",
    });
  });
});

describe("spawnServer's process group (security review, round 6)", () => {
  it("reaches what the leader left running after it ended", async () => {
    const child = spawnServer("/bin/sh", ["-c", "sleep 47 & exit 0"], {
      cwd: tmpdir(),
      env: { PATH: "/usr/bin:/bin" },
    });
    const exited = new Promise((resolve) => child.onExit(resolve));
    await exited;
    expect(child.alive?.()).toBe(true);
    child.signal("SIGKILL");
    await expect.poll(() => child.alive?.(), { timeout: 5000 }).toBe(false);
    // Gone: never signalled again, whoever gets the id next.
    child.signal("SIGTERM");
    expect(child.alive?.()).toBe(false);
  });
});

describe("preview servers", () => {
  it("lists the entries with what each needs", async () => {
    const { service } = harness(
      [WEB, { name: "docs", url: "http://localhost:4000", port: 4000 }, { name: "bad" }],
      { allowed: false },
    );
    const state = await service.list(PROJECT);
    expect(state.servers.map((server) => [server.name, server.status, server.command])).toEqual([
      ["web", "needs-approval", "npm run dev -- --port 5173"],
      ["docs", "ready", null],
      ["bad", "invalid", null],
    ]);
    expect(state.servers[0]).toMatchObject({ where: "apps/web", file: ".claude/launch.json" });
    expect(state.servers[2]?.message).toMatch(/no command to run/);
  });

  it("starts nothing without approval, and opens an entry that runs nothing", async () => {
    const { service, spawned } = harness(
      [WEB, { name: "docs", url: "http://localhost:4000", port: 4000 }],
      {
        allowed: false,
      },
    );
    expect(await service.start({ projectDir: PROJECT, name: "web" })).toMatchObject({
      ok: false,
      reason: "needs-approval",
    });
    expect(await service.start({ projectDir: PROJECT, name: "docs" })).toEqual({
      ok: true,
      url: "http://localhost:4000/",
    });
    expect(await service.start({ projectDir: PROJECT, name: "nope" })).toMatchObject({
      reason: "invalid",
    });
    expect(spawned).toEqual([]);
  });

  it("runs an approved entry through the login shell and answers once it listens", async () => {
    const { service, spawned, listening } = harness([WEB]);
    const started = service.start({ projectDir: PROJECT, name: "web" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spawned).toHaveLength(1);
    const run = spawned[0];
    expect(run?.file).toBe("/bin/bash");
    expect(run?.args).toEqual([
      "-l",
      "-i",
      "-c",
      SERVER_SCRIPT,
      "dawg-preview",
      "MARK",
      "/work/app/apps/web",
      "NODE_ENV=development",
      "PORT=5173",
      "--",
      "npm",
      "run",
      "dev",
      "--",
      "--port",
      "5173",
    ]);
    expect(run?.cwd).toBe("/work/app/apps/web");
    expect(run?.env).toMatchObject({ PORT: "5173", PATH: "/usr/bin" });
    // The entry's variables reach the shell only after its startup files, as words.
    expect(run?.env.NODE_ENV).toBeUndefined();
    expect(run?.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect((await service.list(PROJECT)).servers[0]?.status).toBe("starting");

    listening.add(5173);
    expect(await started).toEqual({ ok: true, url: "http://localhost:5173/" });
    expect((await service.list(PROJECT)).servers[0]?.status).toBe("running");
    // Asking again does not start a second one.
    expect(await service.start({ projectDir: PROJECT, name: "web" })).toEqual({
      ok: true,
      url: "http://localhost:5173/",
    });
    expect(spawned).toHaveLength(1);

    await service.stop({ projectDir: PROJECT, name: "web" });
    expect(run?.child.signals).toEqual(["SIGTERM"]);
    run?.child.exit(null, "SIGTERM");
    expect((await service.list(PROJECT)).servers[0]).toMatchObject({
      status: "stopped",
      message: null,
    });
  });

  it("says why a server failed, with its last lines", async () => {
    const { service, spawned } = harness([WEB]);
    const started = service.start({ projectDir: PROJECT, name: "web" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    spawned[0]?.child.write("\u001b[31mError: Cannot find module 'vite'\u001b[0m\nnpm ERR! code 1");
    spawned[0]?.child.exit(1);
    expect(await started).toEqual({
      ok: false,
      reason: "failed",
      message: "It ended with exit code 1 before it listened on port 5173.",
    });
    const web = (await service.list(PROJECT)).servers[0];
    expect(web).toMatchObject({ status: "failed" });
    expect(web?.output).toEqual(["Error: Cannot find module 'vite'", "npm ERR! code 1"]);
  });

  it("stops a server that never listens", async () => {
    const { service, spawned } = harness([WEB], { readyTimeoutMs: 30 });
    const result = await service.start({ projectDir: PROJECT, name: "web" });
    expect(result).toMatchObject({ ok: false, reason: "failed" });
    expect(spawned[0]?.child.signals[0]).toBe("SIGTERM");
    spawned[0]?.child.exit(null, "SIGTERM");
    expect((await service.list(PROJECT)).servers[0]?.message).toMatch(
      /did not listen on port 5173/,
    );
  });

  it("handles a taken port as autoPort says", async () => {
    const unset = harness([WEB], { busy: [5173] });
    expect(await unset.service.start({ projectDir: PROJECT, name: "web" })).toEqual({
      ok: false,
      reason: "port-busy",
      message: "Port 5173 is in use.",
    });
    const another = unset.service.start({ projectDir: PROJECT, name: "web", anotherPort: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unset.spawned[0]?.args.slice(-2)).toEqual(["--port", "5181"]);
    expect(unset.spawned[0]?.env.PORT).toBe("5181");
    unset.listening.add(5181);
    expect(await another).toEqual({ ok: true, url: "http://localhost:5181/" });

    const off = harness([{ ...WEB, autoPort: false }], { busy: [5173] });
    expect(
      await off.service.start({ projectDir: PROJECT, name: "web", anotherPort: true }),
    ).toMatchObject({
      ok: false,
      reason: "failed",
    });

    const on = harness([{ ...WEB, autoPort: true }], { busy: [5173] });
    void on.service.start({ projectDir: PROJECT, name: "web" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(on.spawned[0]?.env.PORT).toBe("5181");
    on.service.disposeAll();
    expect(on.spawned[0]?.child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("stops the whole group, also what goes on after its leader ended (security review, round 6)", async () => {
    const { service, child } = await runningServer();
    // npm ends; the server it started goes on: still running, and Stop still reaches it.
    child.exit(0, null, true);
    await wait(20);
    expect((await service.list(PROJECT)).servers[0]?.status).toBe("running");
    await service.stop({ projectDir: PROJECT, name: "web" });
    expect(child.signals).toEqual(["SIGTERM"]);
    // SIGTERM did not end it: SIGKILL after killAfterMs, then it is stopped.
    await expect.poll(() => child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await expect.poll(async () => (await service.list(PROJECT)).servers[0]?.status).toBe("stopped");
  });

  it("keeps SIGKILL due when the leader ends on SIGTERM and a child does not", async () => {
    const { service, child } = await runningServer();
    await service.stop({ projectDir: PROJECT, name: "web" });
    child.exit(null, "SIGTERM", true);
    expect((await service.list(PROJECT)).servers[0]?.status).toBe("running");
    await expect.poll(() => child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await expect.poll(async () => (await service.list(PROJECT)).servers[0]?.status).toBe("stopped");
  });

  it("ends the group of a leader that ended before it listened", async () => {
    const { service, spawned } = harness([WEB]);
    const started = service.start({ projectDir: PROJECT, name: "web" });
    await wait(10);
    const child = spawned[0]?.child;
    child?.exit(0, null, true);
    expect(await started).toEqual({
      ok: false,
      reason: "failed",
      message: "It ended with exit code 0 before it listened on port 5173.",
    });
    expect(child?.signals[0]).toBe("SIGTERM");
    await expect.poll(() => child?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect((await service.list(PROJECT)).servers[0]?.status).toBe("failed");
  });

  it("on quit, SIGTERM to every group, then SIGKILL to what is left", async () => {
    const { service, spawned, child } = await runningServer();
    child.exit(0, null, true);
    await service.stopAll();
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(child.alive()).toBe(false);
    // Nothing starts once quitting began.
    expect(await service.start({ projectDir: PROJECT, name: "web" })).toMatchObject({
      ok: false,
    });
    expect(spawned).toHaveLength(1);
  });

  it("shares a start that is on its way, and Stop cancels one not spawned yet", async () => {
    const { service, spawned, listening } = harness([WEB], { allowedMs: 30 });
    const first = service.start({ projectDir: PROJECT, name: "web" });
    await wait(5);
    const second = service.start({ projectDir: PROJECT, name: "web" });
    expect(second).toBe(first);
    await wait(60);
    expect(spawned).toHaveLength(1);
    listening.add(5173);
    expect(await first).toMatchObject({ ok: true });

    const other = harness([WEB], { allowedMs: 30 });
    const pending = other.service.start({ projectDir: PROJECT, name: "web" });
    await other.service.stop({ projectDir: PROJECT, name: "web" });
    expect(await pending).toEqual({
      ok: false,
      reason: "failed",
      message: "It was stopped before it started.",
    });
    expect(other.spawned).toEqual([]);
  });
  it("stops a server whose shell's startup files never finish (round 9)", async () => {
    const { service, spawned } = harness([WEB], { shellTimeoutMs: 30 });
    const result = await service.start({ projectDir: PROJECT, name: "web" });
    expect(result).toEqual({
      ok: false,
      reason: "failed",
      message:
        "The login shell's startup files (such as ~/.zshrc) did not finish within 1 second, so it was stopped.",
    });
    expect(spawned[0]?.child.signals[0]).toBe("SIGTERM");
  });

  it("leaves the shell's marker out of the output, and waits on once it came (round 9)", async () => {
    const { service, spawned } = harness([WEB], { shellTimeoutMs: 40 });
    const started = service.start({ projectDir: PROJECT, name: "web" });
    await wait(10);
    spawned[0]?.child.write("\nMARK\n> vite\n");
    await wait(60);
    // Past the shell's wait, still starting; it ends on its own, and its output is its own.
    expect((await service.list(PROJECT)).servers[0]?.status).toBe("starting");
    spawned[0]?.child.exit(1);
    expect(await started).toMatchObject({ ok: false, message: /exit code 1/ });
    expect((await service.list(PROJECT)).servers[0]?.output).toEqual(["> vite"]);
  });

  it("runs a worktree's own entries in the worktree, with the project's approval (round 9)", async () => {
    const worktree = `${PROJECT}/.dawg/worktrees/fix-login`;
    const { service, spawned, listening, asked, read, changes } = harness([WEB]);
    const started = service.start({ projectDir: PROJECT, folder: worktree, name: "web" });
    await wait(10);
    expect(read).toEqual([worktree]);
    expect(asked).toEqual([`web for ${PROJECT}`]);
    expect(spawned[0]?.cwd).toBe(`${worktree}/apps/web`);
    listening.add(5173);
    expect(await started).toMatchObject({ ok: true });
    expect(changes.at(-1)).toBe(worktree);
    // The worktree's server is its own: the project's entry of the same name is not running.
    expect((await service.list(PROJECT, worktree)).servers[0]?.status).toBe("running");
    expect((await service.list(PROJECT)).servers[0]?.status).toBe("ready");
    await service.stop({ projectDir: PROJECT, folder: worktree, name: "web" });
    expect(spawned[0]?.child.signals).toEqual(["SIGTERM"]);
  });

  it("refuses a folder that is not the project's or one of its worktrees (round 9)", async () => {
    expect(serverHome(PROJECT, undefined)).toBe(PROJECT);
    expect(serverHome(PROJECT, `${PROJECT}/.dawg/worktrees/a`)).toBe(
      `${PROJECT}/.dawg/worktrees/a`,
    );
    for (const folder of [
      "/elsewhere",
      `${PROJECT}/.dawg/worktrees`,
      `${PROJECT}/.dawg/worktrees/a/b`,
      `${PROJECT}/src`,
    ]) {
      expect(serverHome(PROJECT, folder)).toBeNull();
    }
    const { service, spawned, read } = harness([WEB]);
    expect(await service.start({ projectDir: PROJECT, folder: "/elsewhere", name: "web" })).toEqual(
      {
        ok: false,
        reason: "invalid",
        message: "That folder is not the project's or one of its worktrees.",
      },
    );
    expect(read).toEqual([]);
    expect(spawned).toEqual([]);
  });
});
