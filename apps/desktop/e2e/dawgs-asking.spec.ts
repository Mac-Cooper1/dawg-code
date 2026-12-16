/**
 * Making a dawg by asking one (Phase 6, milestone 9) on the real engine, against the scripted mock
 * model server (`packages/mock-model`): Rex suggests a new dawg; the person changes its name, ticks
 * one of the grants it asks for, and makes it. Another suggestion is refused, first at a field the
 * person made invalid, then with "Not now", and nothing is made. Rex suggests a change to itself,
 * side by side. Then a dawg is exported from its menu and imported back through the same card.
 *
 * The first tests are dark, the later ones light. A screenshot of each card, in both themes, goes
 * to e2e/screenshots/dawgs (DAWG_SHOTS names another folder), named `asking-…`.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import type { PreloadApi, ResolvedTheme } from "../src/shared/bridge.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");
const shotDir = process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

const SUGGEST = "Does anyone try the app before we ship it? (kw-suggest)";
const SAID =
  "Not really. Moose checks that it runs, but nobody uses it the way a new person would. Pepper could.";
const MADE_REPLY = "Juniper is ready when you are.";
const ANOTHER = "Should we have someone for the words too? (kw-another)";
const ANOTHER_REPLY = "All right, not now.";
const CHANGE = "Will you lead the release from now on? (kw-change)";
const CHANGE_REPLY = "It applies from my next chat.";

let root: string;
let dataRoot: string;
let home: string;
let tally: string;
let env: Record<string, string>;
let mock: ChildProcess | null = null;
let app: ElectronApplication | null = null;
let page: Page;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

function script() {
  const pepper = {
    name: "Pepper",
    role: "Tester",
    description: "Uses each build the way a new person would, and writes down where it got stuck.",
    instructions:
      "You try things out as someone who has never seen them.\n\nUse only what is on the screen.\nWrite down each step, and the moment you were not sure what to do next.\nDo not fix anything. End with the one change that would have helped most.",
    tools: ["Read", "Write", "Edit", "Glob", "Grep", "WebFetch"],
    grants: [
      { kind: "folder", path: tally, write: false, why: "To read the app's notes" },
      { kind: "host", host: "tally.example", why: "Where the download page is" },
    ],
  };
  const olive = {
    name: "Olive",
    role: "Proofreader",
    description: "Finds the typo you stopped seeing.",
    instructions: "You read every word as the person who will read it.",
  };
  const call = (name: string, args: unknown, text?: string) => ({
    ...(text === undefined ? {} : { text }),
    toolCalls: [{ name, arguments: args }],
  });
  return {
    server: { model: "e2e-model", contextWindow: 32_768 },
    lanes: {
      title: {
        match: { system: "short title" },
        replies: Array.from({ length: 8 }, () => ({ text: "Testing the app" })),
      },
      // The latest message decides: each comes after the ones before in the same chat.
      change: {
        match: { lastUser: "kw-change" },
        replies: [
          call("DawgEdit", {
            role: "Release lead",
            instructions:
              "You lead the release: say who does what, and bring the answers together.",
          }),
          { text: CHANGE_REPLY },
        ],
      },
      another: {
        match: { lastUser: "kw-another" },
        replies: [call("DawgCreate", olive), { text: ANOTHER_REPLY }],
      },
      suggest: {
        match: { lastUser: "kw-suggest" },
        replies: [call("DawgCreate", pepper, SAID), { text: MADE_REPLY }],
      },
    },
  };
}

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

/** Makes the window as tall as `height`, or as the screen allows. */
async function setHeight(height: number): Promise<void> {
  const inner = await app?.evaluate(({ BrowserWindow, screen }, tall) => {
    const window = BrowserWindow.getAllWindows()[0];
    const room = screen.getPrimaryDisplay().workAreaSize.height - 80;
    window?.setContentSize(1440, Math.min(tall, room));
    return window?.getContentSize()[1] ?? tall;
  }, height);
  await page.waitForFunction((tall) => window.innerHeight === tall, inner ?? height);
}

/** The window in both themes, ending in `end`, as tall as it can be, and the card alone. */
async function shoot(name: string, end: ResolvedTheme, card: Locator): Promise<void> {
  await setHeight(1180);
  for (const theme of end === "dark"
    ? (["light", "dark"] as const)
    : (["dark", "light"] as const)) {
    await setAppearance(theme);
    await page.screenshot({
      path: path.join(shotDir, `${name}-${theme}.png`),
      animations: "disabled",
    });
    // And the card alone, whole.
    await card.last().screenshot({
      path: path.join(shotDir, `${name}-card-${theme}.png`),
      animations: "disabled",
    });
  }
  await setHeight(900);
}

/** The folder picker answers with `folder` from now on. */
async function pickFolder(folder: string): Promise<void> {
  await app?.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
  }, folder);
}

/** A dawg's record, found by its name. */
async function recordOf(name: string): Promise<Record<string, unknown> & { id: string }> {
  const dawgs = path.join(dataRoot, "dawgs");
  for (const id of await readdir(dawgs)) {
    if (!id.startsWith("d-")) continue;
    const record = JSON.parse(await readFile(path.join(dawgs, id, "dawg.json"), "utf8")) as {
      name?: string;
    };
    if (record.name === name) return { ...record, id };
  }
  throw new Error(`No record for ${name}`);
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
const log = () => main().getByRole("log", { name: "Transcript" });
const suggestion = () => page.getByRole("region", { name: "Rex suggests a new dawg" });

async function say(words: string): Promise<void> {
  const field = page.getByRole("textbox", { name: "Message to Rex" });
  await field.fill(words);
  await field.press("Enter");
  await expect(log().getByText(words)).toBeVisible();
}

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  // By its own path: a card refuses a folder asked for through a link (/var on a Mac).
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-dawgs-asking-")));
  dataRoot = path.join(root, "data");
  home = path.join(root, "home");
  tally = path.join(home, "code", "tally");
  await mkdir(tally, { recursive: true });
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(script()));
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
  await app?.close();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  problems.length = 0;
});

test("Rex suggests a new dawg; the person changes its name, ticks one grant and makes it", async () => {
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await main().getByRole("button", { name: /^Lead/ }).first().click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Rex");
  await page.getByRole("button", { name: "Make Rex" }).click();
  await expect(main().getByRole("heading", { name: "Rex is ready" })).toBeVisible();

  await say(SUGGEST);
  await expect(log().getByText(SAID)).toBeVisible({ timeout: 30_000 });
  const card = suggestion();
  await expect(card).toBeVisible();
  await expect(row("Rex")).toHaveAccessibleName("Rex, Lead, Needs you: a new dawg");
  await expect(card.getByRole("textbox", { name: "Name" })).toHaveValue("Pepper");
  await expect(card.getByRole("textbox", { name: "Instructions" })).toHaveValue(/Use only what/);
  const boxes = card.getByRole("checkbox");
  await expect(boxes).toHaveCount(2);
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(boxes.nth(1)).not.toBeChecked();
  // Nothing is made while it waits.
  expect(
    (await readdir(path.join(dataRoot, "dawgs"))).filter((n) => n.startsWith("d-")),
  ).toHaveLength(1);
  await shoot("asking-30-new-dawg", "dark", card);

  await card.getByRole("textbox", { name: "Name" }).fill("Juniper");
  await card.getByRole("textbox", { name: "Handle" }).fill("juniper");
  await expect(card.getByText(`Read the folder ${tally}`)).toBeVisible();
  await boxes.nth(0).check();
  await expect(boxes.nth(0)).toBeChecked();
  await card.getByRole("button", { name: /^Make Juniper/ }).click();

  await expect(log().getByText("You made Juniper")).toBeVisible();
  await expect(log().getByText(MADE_REPLY)).toBeVisible({ timeout: 30_000 });
  await expect(row("Juniper")).toBeVisible();
  const juniper = await recordOf("Juniper");
  const rex = await recordOf("Rex");
  expect(juniper).toMatchObject({
    handle: "juniper",
    role: "Tester",
    mode: "default",
    createdBy: { kind: "dawg", id: rex.id, name: "Rex" },
  });
  expect(
    await readFile(path.join(dataRoot, "dawgs", juniper.id, "INSTRUCTIONS.md"), "utf8"),
  ).toMatch(/^You try things out/);
  expect(problems).toEqual([]);
});

test("another suggestion is refused at a field, then not now, and nothing is made", async () => {
  await setAppearance("light");
  await say(ANOTHER);
  const card = suggestion();
  await expect(card.getByRole("textbox", { name: "Name" })).toHaveValue("Olive");
  await card.getByRole("textbox", { name: "Handle" }).fill("juniper");
  await card.getByRole("button", { name: /^Make Olive/ }).click();
  await expect(card.getByRole("alert")).toHaveText("@juniper is taken. Choose another handle.");
  await shoot("asking-31-refused", "light", card);
  await card.getByRole("button", { name: "Not now" }).click();
  await expect(log().getByText("You said not now")).toBeVisible();
  await expect(log().getByText(ANOTHER_REPLY)).toBeVisible({ timeout: 30_000 });
  await expect(row("Olive")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("Rex suggests a change to itself, side by side, which applies after a yes", async () => {
  await say(CHANGE);
  const card = page.getByRole("region", { name: "Rex suggests a change to itself" });
  await expect(card).toBeVisible({ timeout: 30_000 });
  const role = card.getByRole("region", { name: "Role" });
  await expect(role.getByText("Lead", { exact: true })).toBeVisible();
  await expect(role.getByRole("textbox", { name: "Suggested" })).toHaveValue("Release lead");
  await shoot("asking-32-change", "light", card);
  await card.getByRole("button", { name: /^Change Rex/ }).click();
  await expect(log().getByText("You changed Rex’s role and instructions")).toBeVisible();
  await expect(log().getByText(CHANGE_REPLY)).toBeVisible({ timeout: 30_000 });
  expect(await recordOf("Rex")).toMatchObject({ role: "Release lead" });
  expect(problems).toEqual([]);
});

test("a dawg exported from its menu comes back through the same card", async () => {
  const out = path.join(root, "exported");
  await mkdir(out);
  await pickFolder(out);
  await row("Juniper").focus();
  await sidebar().getByRole("button", { name: "More for Juniper" }).click();
  await page.getByRole("menuitem", { name: "Export…" }).click();
  await expect(page.getByText(`Exported Juniper to ${out}`)).toBeVisible();
  expect((await readdir(out)).sort()).toEqual(["INSTRUCTIONS.md", "dawg.json"]);

  // Milestone 8: the sidebar's New is a menu: a new dawg, or a new group chat.
  await sidebar().getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /^New dawg/ }).click();
  await main().getByRole("button", { name: "Import a dawg…" }).click();
  const card = page.getByRole("region", { name: "A dawg from a folder" });
  await expect(card).toBeVisible();
  await expect(card.getByRole("textbox", { name: "Name" })).toHaveValue("Juniper");
  // Its handle is the dawg's it came from: the card says so there.
  await expect(card.getByText("@juniper is taken. Choose another handle.")).toBeVisible();
  await expect(card.getByRole("checkbox")).toHaveCount(0);
  await shoot("asking-33-import", "light", card);
  await card.getByRole("textbox", { name: "Name" }).fill("Juniper Two");
  await card.getByRole("textbox", { name: "Handle" }).fill("juniper-2");
  await card.getByRole("button", { name: /^Make Juniper Two/ }).click();
  await expect(row("Juniper Two")).toBeVisible();
  await expect(main().getByRole("heading", { name: "Juniper Two is ready" })).toBeVisible();
  const copy = await recordOf("Juniper Two");
  expect(copy).toMatchObject({ role: "Tester", mode: "default", createdBy: { kind: "person" } });
  expect((copy.grants as { folders: unknown[] }).folders).toEqual([]);
  const original = await recordOf("Juniper");
  expect(await readFile(path.join(dataRoot, "dawgs", copy.id, "INSTRUCTIONS.md"), "utf8")).toBe(
    await readFile(path.join(dataRoot, "dawgs", original.id, "INSTRUCTIONS.md"), "utf8"),
  );
  expect(problems).toEqual([]);
});

// Given as `dawg.grant` gives one (packages/engine/src/dawgs/proposal-grants.ts).
test("only the box the person ticked was given", async () => {
  const grants = (await recordOf("Juniper")).grants as {
    folders: { path: string; access: string }[];
    hosts: string[];
  };
  // Exactly the folder the card showed.
  expect(grants.folders).toEqual([{ path: tally, access: "read" }]);
  expect(grants.hosts).toEqual([]);
  expect(problems).toEqual([]);
});
