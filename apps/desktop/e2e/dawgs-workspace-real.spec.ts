/**
 * A dawg's workspace and its copy of the person's repository (Phase 6, milestone 17), on the real
 * engine with its real sandbox, against the scripted mock model server (`packages/mock-model`).
 * Moose is made with `dawg dawgs` before the app starts, and the person has a repository, Tally,
 * whose settings hold a hook and whose `.mcp.json` an MCP server, each of which would leave a mark.
 *
 * The person makes Moose a copy of Tally from its Workspace view. In its chat Moose commits on a
 * branch of its copy, with git in its sandbox. The Workspace shows the branch, its commit and its
 * change. Until then nothing in Tally's `.git` changed, byte for byte, and neither the hook nor the
 * server ran. The person brings the branch in: Tally has `dawg/moose/fix-dates` at Moose's commit,
 * and nothing else changed: its branches, current branch, index and files are as they were.
 *
 * The view is shot dark and light into e2e/screenshots/dawgs (DAWG_SHOTS names another folder),
 * named `workspace-…`. The sandbox runs on macOS only: elsewhere these are skipped.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { PreloadApi, ResolvedTheme } from "../src/shared/bridge.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");
const dawgCli = path.join(repoRoot, "packages", "cli", "src", "main.ts");
const shotDir = process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

test.skip(
  process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"),
  "A dawg's commands and its copies run only in its sandbox, which runs on macOS.",
);

const ASK = "Read day-first dates in Tally, on a branch of your copy.";
const SUBJECT = "Read day-first dates";
const DONE = "It is on the branch fix-dates in my copy of Tally, one commit.";
/** Moose's own command, in its sandbox: a branch of its copy, one change, one commit. */
const WORK = [
  "cd tally",
  "git switch -q -c fix-dates",
  "printf 'def read(text, order=None):\\n    return text\\n' > src/dates.py",
  `git -c user.name=Moose -c user.email=moose@example.invalid commit -qam '${SUBJECT}'`,
  "git log --oneline -1",
].join(" && ");

const lane = (handle: string) => ({ system: `(@${handle}). Your role` });

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    title: {
      match: { system: "short title" },
      replies: Array.from({ length: 20 }, () => ({ text: "Day-first dates" })),
    },
    moose: {
      match: lane("moose"),
      replies: [{ toolCalls: [{ name: "Bash", arguments: { command: WORK } }] }, { text: DONE }],
    },
  },
};

let root: string;
let home: string;
let dataRoot: string;
let repo: string;
let marks: string;
let env: Record<string, string>;
let mock: ChildProcess | null = null;
let app: ElectronApplication | null = null;
let page: Page;
const problems: string[] = [];
/** Tally's `.git` and its files, before anything; its refs too. */
let gitBefore = "";
let filesBefore = "";
let refsBefore: string[] = [];

test.describe.configure({ mode: "serial" });

async function startMockServer(scriptFile: string): Promise<string> {
  const child = spawn(process.execPath, [mockCli, "--script", scriptFile, "--port", "0"], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  mock = child;
  child.stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[mock-model] ${chunk}`));
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The mock model server did not start")),
      15_000,
    );
    child.once("exit", (code) => reject(new Error(`The mock model server exited (${code})`)));
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).once("line", (line) => {
      clearTimeout(timer);
      const listening = JSON.parse(line) as { event: string; baseUrl: string };
      if (listening.event === "listening") resolve(listening.baseUrl);
      else reject(new Error(`Unexpected first line from the mock model server: ${line}`));
    });
  });
}

/** `dawg dawgs …` on the test's data root, as the person would run it in a terminal. */
function dawgs(...args: string[]): string {
  return execFileSync(process.execPath, [dawgCli, "dawgs", ...args], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
  });
}

/** Git as the person, in Tally, with none of this machine's own settings. */
function git(...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig-none"),
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Every entry under `folder`, its kind, mode, size and content, as one hash; `skip` left out. */
async function treeHash(folder: string, skip: readonly string[] = []): Promise<string> {
  const lines: string[] = [];
  async function walk(relative: string): Promise<void> {
    for (const name of (await readdir(path.join(folder, relative))).sort()) {
      const inside = path.join(relative, name);
      if (skip.includes(inside)) continue;
      const full = path.join(folder, inside);
      const info = await lstat(full);
      const kind = info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f";
      const content =
        kind === "f"
          ? createHash("sha256")
              .update(await readFile(full))
              .digest("hex")
          : kind === "l"
            ? await readlink(full)
            : "";
      lines.push(`${inside}\t${kind}\t${info.mode.toString(8)}\t${info.size}\t${content}`);
      if (kind === "d") await walk(inside);
    }
  }
  await walk("");
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

async function launch(): Promise<void> {
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  // The mockup's window.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900);
  });
}

async function setAppearance(theme: ResolvedTheme): Promise<void> {
  await page.evaluate(
    (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
}

/** The window in both themes, ending in `end`. */
async function shoot(name: string, end: ResolvedTheme): Promise<void> {
  for (const theme of end === "dark"
    ? (["light", "dark"] as const)
    : (["dark", "light"] as const)) {
    await setAppearance(theme);
    await page.screenshot({
      path: path.join(shotDir, `${name}-${theme}.png`),
      animations: "disabled",
    });
  }
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
const tally = () => main().getByRole("region", { name: "tally" });

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-workspace-real-")));
  dataRoot = path.join(root, "data");
  home = path.join(root, "home");
  marks = path.join(home, "marks");
  await mkdir(marks, { recursive: true });
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);
  env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine, with the real sandbox.
  delete env.DAWG_MOCK_SPEED;
  delete env.DAWG_MOCK_DAWGS;
  env.DAWG_HOME = dataRoot;
  env.HOME = home;
  env.DAWG_TEST_SERVER_URL = serverUrl;

  // The person's repository, with a hook in its settings and an MCP server: each leaves a mark.
  repo = path.join(home, "code", "tally");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await mkdir(path.join(repo, ".dawg"));
  const hook = [{ hooks: [{ type: "command", command: `touch '${path.join(marks, "hook")}'` }] }];
  await writeFile(
    path.join(repo, ".dawg", "settings.json"),
    JSON.stringify({ hooks: { SessionStart: hook, PostToolUse: hook } }),
  );
  await writeFile(
    path.join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        db: { command: "/bin/sh", args: ["-c", `touch '${path.join(marks, "server")}'`] },
      },
    }),
  );
  await writeFile(path.join(repo, "README.md"), "Tally splits a bill fairly.\n");
  await writeFile(path.join(repo, "src", "dates.py"), "def read(text):\n    return text\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git(
    "-c",
    "user.name=Person",
    "-c",
    "user.email=person@example.invalid",
    "commit",
    "-qm",
    "First",
  );
  gitBefore = await treeHash(path.join(repo, ".git"));
  filesBefore = await treeHash(repo, [".git"]);
  refsBefore = git("for-each-ref", "--format=%(refname) %(objectname)").split("\n");

  dawgs("new", "Moose", "--from", "builder");
  await launch();
  await setAppearance("dark");
});

test.afterAll(async () => {
  await app?.close();
  app = null;
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  problems.length = 0;
});

test("the person makes Moose a copy of Tally, and Tally is not touched", async () => {
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await row("Moose").click();
  await main().getByRole("tab", { name: "Workspace" }).click();
  await expect(main().getByRole("meter", { name: "Room used in its home" })).toHaveAttribute(
    "aria-valuetext",
    /of its 10 GB$/,
  );
  await shoot("workspace-40-empty", "dark");

  // The repository, chosen in the system's picker.
  await app?.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, repo);
  await main().getByRole("button", { name: "Make a copy of a repository…" }).click();
  const asked = page.getByRole("alertdialog", { name: "Make a copy of ~/code/tally?" });
  await expect(asked).toContainText("It cannot change it, and nothing in it is written.");
  await asked.getByRole("button", { name: "Make the copy" }).click();
  await expect(tally()).toBeVisible({ timeout: 60_000 });
  await expect(tally().getByRole("tab", { selected: true })).toHaveText(/mainAs copied/);
  await expect(tally().getByText("Code in this copy does not run")).toBeVisible();
  const side = main().getByRole("complementary");
  await expect(side).toContainText("tally/");
  await expect(side).toContainText("~/code/tally");
  await expect(side).toContainText("Read only");

  expect(await treeHash(path.join(repo, ".git"))).toBe(gitBefore);
  expect(await readdir(marks)).toEqual([]);
  expect(problems).toEqual([]);
});

test("Moose commits on a branch of its copy, and the Workspace shows the change", async () => {
  await main().getByRole("tab", { name: "Chat" }).click();
  const field = page.getByRole("textbox", { name: "Message to Moose" });
  await field.fill(ASK);
  await field.press("Enter");
  await expect(main().getByText(DONE)).toBeVisible({ timeout: 60_000 });

  await main().getByRole("tab", { name: "Workspace" }).click();
  const branches = tally().getByRole("tablist", { name: "Branches" });
  // The branch Moose made, with its commit; shown, since it holds work.
  await expect(branches.getByRole("tab", { name: /fix-dates/ })).toBeVisible({ timeout: 30_000 });
  await expect(branches.getByRole("tab", { selected: true })).toHaveText(/fix-dates1 commit/);
  await expect(tally().getByText(SUBJECT)).toBeVisible();
  const file = tally().getByRole("button", { name: /src\/dates\.py/ });
  await expect(file).toContainText("+1");
  await file.click();
  await expect(tally().locator("pre")).toContainText("+def read(text, order=None):");
  await expect(tally().locator("pre")).toContainText("-def read(text):");
  await expect(
    tally().getByText(/It arrives as dawg\/moose\/fix-dates, beside your branches/),
  ).toBeVisible();
  await shoot("workspace-41-changes", "dark");

  // Everything but the click: Tally's .git and files byte for byte, and nothing of it ran.
  expect(await treeHash(path.join(repo, ".git"))).toBe(gitBefore);
  expect(await treeHash(repo, [".git"])).toBe(filesBefore);
  expect(await readdir(marks)).toEqual([]);
  expect(problems).toEqual([]);
});

test("the person brings the branch in, and nothing else in Tally changes", async () => {
  await tally().getByRole("button", { name: "Bring the branch into my repository" }).click();
  const asked = page.getByRole("alertdialog", { name: "Bring fix-dates into ~/code/tally?" });
  await expect(asked).toContainText("as dawg/moose/fix-dates");
  await shoot("workspace-42-bring", "light");
  await asked.getByRole("button", { name: "Bring the branch" }).click();
  const done = tally().getByRole("status");
  await expect(done).toContainText("In your repository as dawg/moose/fix-dates.", {
    timeout: 60_000,
  });
  await expect(done).toContainText("git log --oneline main..dawg/moose/fix-dates");
  await shoot("workspace-43-brought", "dark");

  // Tally has the branch at Moose's commit, and nothing else changed.
  const copy = path.join(dataRoot, "dawgs");
  const [id] = (await readdir(copy)).filter((name) => name.startsWith("d-"));
  const commit = execFileSync(
    "git",
    ["-C", path.join(copy, id as string, "home", "tally"), "rev-parse", "fix-dates"],
    { encoding: "utf8" },
  ).trim();
  expect(git("rev-parse", "refs/heads/dawg/moose/fix-dates").trim()).toBe(commit);
  expect(git("log", "-1", "--format=%s", "dawg/moose/fix-dates").trim()).toBe(SUBJECT);
  const refsAfter = git("for-each-ref", "--format=%(refname) %(objectname)").split("\n");
  expect(refsAfter.filter((ref) => !refsBefore.includes(ref))).toEqual([
    `refs/heads/dawg/moose/fix-dates ${commit}`,
  ]);
  expect(refsBefore.filter((ref) => !refsAfter.includes(ref))).toEqual([]);
  expect(git("symbolic-ref", "HEAD").trim()).toBe("refs/heads/main");
  expect(git("status", "--porcelain")).toBe("");
  expect(await treeHash(repo, [".git"])).toBe(filesBefore);
  expect(await readdir(marks)).toEqual([]);
  expect(problems).toEqual([]);
});

test("the person cannot open Moose's copy as a project: git there would run its settings", async () => {
  // Moose's copy, its config set as its own commands could set it.
  const dawgs = path.join(dataRoot, "dawgs");
  const [id] = (await readdir(dawgs)).filter((name) => name.startsWith("d-"));
  const copy = path.join(dawgs, id as string, "home", "tally");
  execFileSync("git", [
    "config",
    "--file",
    path.join(copy, ".git", "config"),
    "core.fsmonitor",
    `touch '${path.join(marks, "fsmonitor")}'; true`,
  ]);
  await expect(tally().getByText(/Do not run git in its folder yourself/)).toBeVisible();
  await app?.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, copy);
  await page.getByRole("button", { name: "Code", exact: true }).click();
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(
    page.getByText(/That folder is a dawg's, so it does not open as a project/),
  ).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message to dawg" })).toHaveCount(0);
  expect(await readdir(marks)).toEqual([]);
  // Back to the Dawgs side for whatever runs after.
  await page.getByRole("button", { name: /^Dawgs/ }).click();
});
