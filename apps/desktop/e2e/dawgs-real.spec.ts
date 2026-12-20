/**
 * The Dawgs tab (Phase 6, milestone 4) on the real engine, against the scripted mock model server
 * (`packages/mock-model`): a dawg made from a starting role and talked to, the app quit and started
 * again, the dawg found with its role and its whole conversation, and the talk carried on. Then
 * deleting: refused while another process has one of the dawg's chats open, done once it closes,
 * and done while the app itself has the chat open. A deleted dawg's folder goes to `trash/` in the
 * test's data root (main's stand-in for the Trash in tests, `src/main/dawg-trash.ts`).
 *
 * Last, nothing runs git in a dawg's folder (confinement review): a repository planted in a
 * dawg's home, whose config names a command, is never asked anything when its chat opens and its
 * Files, Changes and Terminal panes show, and no shell starts there, from the pane or from main.
 *
 * And About gives and takes back grants on the real engine, which checks them.
 *
 * The first run is dark, the relaunch light. A screenshot of each screen goes to
 * e2e/screenshots/dawgs (DAWG_SHOTS names another folder), named `real-…`.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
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
const lockModule = path.join(repoRoot, "packages", "engine", "src", "session", "lock.ts");
const shotDir = process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

const FIRST = "What should I do first this week? (kw-week)";
const FIRST_REPLY = "First, list what is due by Friday.";
const SECOND = "And after that?";
const SECOND_REPLY = "Then put the rest in the order you would drop them.";
const SCOUT = "Find the release date of version 2. (kw-scout)";
const SCOUT_REPLY = "Version 2 came out in March.";

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    title: {
      match: { system: "short title" },
      replies: Array.from({ length: 6 }, () => ({ text: "Planning the week" })),
    },
    hazel: {
      match: { bodyIncludes: "kw-week" },
      replies: [{ text: FIRST_REPLY }, { text: SECOND_REPLY }],
    },
    scout: { match: { bodyIncludes: "kw-scout" }, replies: [{ text: SCOUT_REPLY }] },
  },
};

let root: string;
let dataRoot: string;
let env: Record<string, string>;
let mock: ChildProcess | null = null;
let holder: ChildProcess | null = null;
let app: ElectronApplication | null = null;
let page: Page;
const problems: string[] = [];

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

/** Another process that has a chat open: it holds the chat's lock, as an engine does. */
async function holdChat(lockFile: string): Promise<void> {
  const source = [
    `import { acquireLock } from ${JSON.stringify(lockModule)};`,
    `await acquireLock(process.argv[1], "Chat");`,
    `console.log("held");`,
    "setInterval(() => {}, 1 << 30);",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, lockFile], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  holder = child;
  await new Promise<void>((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`The chat holder exited (${code})`)));
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).once("line", () => resolve());
  });
}

async function releaseChat(): Promise<void> {
  const child = holder;
  holder = null;
  if (child === null || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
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

async function quit(): Promise<void> {
  await app?.close();
  app = null;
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

/** A dawg's folder, found by its name in its record. */
async function folderOf(name: string): Promise<{ id: string; folder: string }> {
  const dawgs = path.join(dataRoot, "dawgs");
  for (const id of await readdir(dawgs)) {
    if (!id.startsWith("d-")) continue;
    const record = JSON.parse(await readFile(path.join(dawgs, id, "dawg.json"), "utf8")) as {
      name?: string;
    };
    if (record.name === name) return { id, folder: path.join(dawgs, id) };
  }
  throw new Error(`No folder for ${name}`);
}

async function chatsOf(folder: string): Promise<string[]> {
  const names = await readdir(path.join(folder, "chats")).catch(() => [] as string[]);
  return names.filter((name) => name.endsWith(".jsonl"));
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** The window's place on the Dawgs side, once its debounced save has reached the data root. */
async function savedAs(dawgs: { shown: boolean; dawgId: string | null }): Promise<void> {
  const saved = async () => {
    const file = await readFile(path.join(dataRoot, "state.json"), "utf8").catch(() => "{}");
    const windows = (JSON.parse(file) as { windows?: Record<string, { dawgs?: unknown }> }).windows;
    const { shown, dawgId } = (windows?.main?.dawgs ?? {}) as Record<string, unknown>;
    return { shown, dawgId };
  };
  await expect.poll(saved).toEqual(dawgs);
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
const log = () => main().getByRole("log", { name: "Transcript" });

async function rowMenu(name: string, item: string): Promise<void> {
  await row(name).focus();
  await sidebar()
    .getByRole("button", { name: `More for ${name}` })
    .click();
  await page.getByRole("menuitem", { name: item }).click();
}

async function makeFromRole(role: string, name: string): Promise<void> {
  await main()
    .getByRole("button", { name: new RegExp(`^${role}`) })
    .first()
    .click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue(name);
  await page.getByRole("button", { name: `Make ${name}` }).click();
  await expect(row(name)).toBeVisible();
  await expect(main().getByRole("heading", { name: `${name} is ready` })).toBeVisible();
}

async function say(name: string, words: string, reply: string): Promise<void> {
  const field = page.getByRole("textbox", { name: `Message to ${name}` });
  await field.fill(words);
  await field.press("Enter");
  await expect(log().getByText(words)).toBeVisible();
  await expect(log().getByText(reply)).toBeVisible({ timeout: 30_000 });
}

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  root = await mkdtemp(path.join(tmpdir(), "dawg-dawgs-real-"));
  dataRoot = path.join(root, "data");
  const home = path.join(root, "home");
  await mkdir(home);
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);
  env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine.
  delete env.DAWG_MOCK_SPEED;
  delete env.DAWG_MOCK_DAWGS;
  env.DAWG_HOME = dataRoot;
  env.HOME = home;
  env.DAWG_TEST_SERVER_URL = serverUrl;
  await launch();
  await setAppearance("dark");
});

test.afterAll(async () => {
  await quit();
  await releaseChat();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  problems.length = 0;
});

test("a dawg made from a starting role answers in its chat", async () => {
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await expect(main().getByRole("heading", { name: "Who do you need first?" })).toBeVisible();
  await makeFromRole("Planner", "Hazel");
  await expect(row("Hazel")).toHaveAccessibleName("Hazel, Planner, Resting");
  await say("Hazel", FIRST, FIRST_REPLY);
  await expect(row("Hazel")).toHaveAccessibleName("Hazel, Planner, Resting");
  await shoot("real-20-chat", "dark");
  // Its chat is in its own folder, and nowhere on the Code side.
  const { folder } = await folderOf("Hazel");
  expect(await chatsOf(folder)).toHaveLength(1);
  await page.keyboard.press("Meta+1");
  await expect(page.getByRole("navigation", { name: "Sessions" })).toBeVisible();
  await expect(page.getByText(FIRST)).toHaveCount(0);
  await page.keyboard.press("Meta+2");
  await expect(log().getByText(FIRST_REPLY)).toBeVisible();
  expect(problems).toEqual([]);
});

test("after a quit and a start, the dawg is there with its role and the whole conversation", async () => {
  await setAppearance("light");
  const hazel = await folderOf("Hazel");
  await savedAs({ shown: true, dawgId: hazel.id });
  await quit();
  await launch();
  await expect(sidebar()).toBeVisible();
  await expect(row("Hazel")).toHaveAccessibleName("Hazel, Planner, Resting");
  await expect(main().getByRole("heading", { level: 2, name: /^Hazel/ })).toContainText("Planner");
  await expect(log().getByText(FIRST)).toBeVisible();
  await expect(log().getByText(FIRST_REPLY)).toBeVisible();
  // It carries on from there: the model is sent the conversation so far.
  await say("Hazel", SECOND, SECOND_REPLY);
  await shoot("real-21-after-restart", "light");
  // About reads the record the engine kept.
  await page.getByRole("tab", { name: "About" }).click();
  await expect(page.getByRole("textbox", { name: "Role" })).toHaveValue("Planner");
  await expect(page.getByRole("textbox", { name: "Instructions" })).not.toHaveValue("");
  await page.getByRole("tab", { name: /^Chat/ }).click();
  expect(problems).toEqual([]);
});

test("deleting waits for another process to close the dawg's chat, then goes to the Trash", async () => {
  // Milestone 8: the sidebar's New is a menu: a new dawg, or a new group chat.
  await sidebar().getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /^New dawg/ }).click();
  await page.getByRole("radio", { name: "Researcher" }).click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Scout");
  await page.getByRole("button", { name: "Make Scout" }).click();
  await expect(main().getByRole("heading", { name: "Scout is ready" })).toBeVisible();
  await say("Scout", SCOUT, SCOUT_REPLY);
  const scout = await folderOf("Scout");
  const [chat] = await chatsOf(scout.folder);
  expect(chat).toBeDefined();

  // Away from Scout's chat, the app quits; another process opens that chat; the app comes back.
  await savedAs({ shown: true, dawgId: scout.id });
  await quit();
  await holdChat(path.join(scout.folder, "chats", `${(chat ?? "").replace(/\.jsonl$/, "")}.lock`));
  await launch();
  await expect(row("Scout")).toBeVisible();
  // The window comes back to Scout, whose chat it cannot open: it says why.
  await expect(main().getByText("The chat with Scout could not be opened.")).toBeVisible();
  await expect(main().getByText(/This chat with Scout is open in another dawg-code/)).toBeVisible();
  await shoot("real-22-chat-open-elsewhere", "light");
  await rowMenu("Scout", "Delete…");
  const dialog = page.getByRole("alertdialog", { name: "Delete Scout?" });
  await dialog.getByRole("button", { name: "Delete" }).click();
  // In the engine's words alone, which say that nothing was deleted.
  await expect(
    page.getByText(
      "A chat with Scout is open in another dawg-code, so nothing was deleted. Close it there first.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(row("Scout")).toBeVisible();
  expect(await exists(scout.folder)).toBe(true);
  await shoot("real-23-delete-refused", "light");

  // Closed there, the chat opens here; deleting closes it and moves the folder.
  await releaseChat();
  await main().getByRole("button", { name: "Try again" }).click();
  await expect(log().getByText(SCOUT_REPLY)).toBeVisible();
  await rowMenu("Scout", "Delete…");
  await page
    .getByRole("alertdialog", { name: "Delete Scout?" })
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(row("Scout")).toHaveCount(0);
  expect(await exists(scout.folder)).toBe(false);
  expect(await chatsOf(path.join(dataRoot, "trash", scout.id))).toHaveLength(1);
  expect(problems).toEqual([]);
});

test("deleting the dawg whose chat the app has open closes it first", async () => {
  await row("Hazel").click();
  await expect(log().getByText(SECOND_REPLY)).toBeVisible();
  const hazel = await folderOf("Hazel");
  await page.getByRole("tab", { name: "About" }).click();
  await page.getByRole("button", { name: "Delete Hazel…" }).click();
  await page
    .getByRole("alertdialog", { name: "Delete Hazel?" })
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(main().getByRole("heading", { name: "Who do you need first?" })).toBeVisible();
  expect(await exists(hazel.folder)).toBe(false);
  const trashed = path.join(dataRoot, "trash", hazel.id);
  expect(await chatsOf(trashed)).toHaveLength(1);
  // Nothing in the folder put back says a chat is still open.
  const locks = (await readdir(path.join(trashed, "chats"))).filter((name) =>
    name.endsWith(".lock"),
  );
  expect(locks).toEqual([]);
  expect(problems).toEqual([]);
});

test("nothing runs in a dawg's folder: its chat, its files, its changes, no terminal", async () => {
  // A dawg's own commands may make a repository in its home, with a config that names a command.
  await makeFromRole("Builder", "Moose");
  const moose = await folderOf("Moose");
  const home = path.join(moose.folder, "home");
  const ran = path.join(root, "fsmonitor-ran");
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, "notes.md"), "Plans.\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: home, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q");
  git("add", "notes.md");
  git("config", "core.fsmonitor", `echo ran >> '${ran}'; false #`);

  // A new chat gathers the session's facts; the panes beside it list and compare files.
  await page.getByRole("button", { name: "Moose’s chats" }).click();
  await page.getByRole("menuitem", { name: "New chat" }).click();
  await expect(main().getByRole("heading", { name: "A new chat with Moose" })).toBeVisible();
  const panes = page.getByRole("navigation", { name: "Side panes" });
  await panes.getByRole("button", { name: "Files" }).click();
  const dock = page.getByRole("complementary", { name: "Side panes" });
  await expect(dock.getByText("notes.md")).toBeVisible();
  await panes.getByRole("button", { name: /^Changes/ }).click();
  // Milestone 17: a dawg's changes are on branches of its copies, in its Workspace.
  await expect(dock.getByRole("heading", { name: "In its Workspace" })).toBeVisible();
  await expect(dock.getByRole("button", { name: "Open its Workspace" })).toBeVisible();
  // No shell starts there: a prompt that runs git would run the dawg's command as the person.
  await panes.getByRole("button", { name: "Terminal" }).click();
  await expect(
    dock.getByText("A terminal in Moose’s folder will come in a later version"),
  ).toBeVisible();
  await expect(dock.getByRole("button", { name: "New terminal" })).toHaveCount(0);
  const newest =
    (await chatsOf(moose.folder))
      .sort()
      .at(-1)
      ?.replace(/\.jsonl$/, "") ?? "";
  const refused = await page.evaluate(
    async ({ sessionId, cwd }) =>
      (window as PreloadWindow).dawgPreload?.terminal
        .open({ sessionId, cwd, cols: 80, rows: 24 })
        .then(
          () => "opened",
          (error: unknown) => String(error),
        ),
    { sessionId: newest, cwd: home },
  );
  expect(refused).toContain("runs no programs in a dawg's folder");
  // An `@` mention lists the folder's files too.
  const field = page.getByRole("textbox", { name: "Message to Moose" });
  await field.fill("@note");
  await expect(page.getByRole("option", { name: /notes\.md/ })).toBeVisible();
  await field.fill("");
  await shoot("real-24-panes-beside-a-chat", "light");
  expect(await exists(ran)).toBe(false);
  expect(problems).toEqual([]);
});

test("About gives grants and takes them back, saying what stops", async () => {
  // Moose, made above; a folder for it beside the test's own, chosen in the system's picker.
  const shared = path.join(root, "shared-notes");
  await mkdir(shared, { recursive: true });
  await app?.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, shared);
  await row("Moose").click();
  await page.getByRole("tab", { name: "About" }).click();
  const sites = page.getByRole("list", { name: "Sites it opens without asking" });
  const folders = page.getByRole("list", { name: "Folders besides its own" });
  await expect(sites).toHaveText(
    /None\. It asks before it opens a new one, and its commands reach no site\./,
  );

  // A name only a private network gives is refused at its section, in the engine's words.
  await page.getByRole("button", { name: "Add a site for Moose" }).click();
  await page.getByRole("textbox", { name: "Site" }).fill("printer.local");
  await page.getByRole("textbox", { name: "Site" }).press("Enter");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("alert").filter({ hasText: /private network/ })).toBeVisible();
  await sites.getByRole("button", { name: "Take back printer.local" }).click();

  await page.getByRole("button", { name: "Add a site for Moose" }).click();
  await page.getByRole("textbox", { name: "Site" }).fill("docs.example.com");
  await page.getByRole("textbox", { name: "Site" }).press("Enter");
  await page.getByRole("button", { name: "Add a folder for Moose" }).click();
  await expect(folders).toContainText("shared-notes");
  await page.getByRole("button", { name: /^What it may do in .*shared-notes: Read only$/ }).click();
  await page.getByRole("menuitemradio", { name: "Can change" }).click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("region", { name: "Save changes" })).toHaveCount(0);
  const record = async () => {
    const { folder } = await folderOf("Moose");
    return JSON.parse(await readFile(path.join(folder, "dawg.json"), "utf8")) as {
      grants?: { folders?: { path: string; access: string }[]; hosts?: string[] };
    };
  };
  const real = await realpath(shared);
  expect((await record()).grants).toMatchObject({
    folders: [{ path: real, access: "write" }],
    hosts: ["docs.example.com"],
  });
  await shoot("real-25-about-grants", "light");

  // Taking one back says what stops before it is sent.
  await sites.getByRole("button", { name: "Take back docs.example.com" }).click();
  const bar = page.getByRole("region", { name: "Save changes" });
  await expect(bar).toContainText("Taking a grant back stops Moose’s running commands at once.");
  await bar.getByRole("button", { name: "Save changes" }).click();
  await expect(bar).toHaveCount(0);
  expect((await record()).grants?.hosts ?? []).toEqual([]);
  expect(problems).toEqual([]);
});
