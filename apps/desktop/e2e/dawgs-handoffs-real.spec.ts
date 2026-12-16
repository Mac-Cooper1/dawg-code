/**
 * Handoffs that wait (Phase 6, milestone 6) on the real engine, against the scripted mock model
 * server (`packages/mock-model`). Four dawgs are made with `dawg dawgs` before the app starts, and
 * Rex may hand work to Scout and Biscuit. The person asks Rex for release notes: Rex hands parts to
 * Scout and Biscuit, its chat shows a row for each under one line from Rex, with what each was
 * asked, what it does, then its answer, and the roster says Biscuit works for Rex meanwhile. "Show
 * work" opens a teammate's run, which begins with Rex's words. Then Rex hands work to Moose, which
 * it has no grant for: the card asks the person, who allows it once, and Moose's row follows.
 *
 * Each dawg's requests reach the model with its own system message, so a lane per dawg answers it
 * ("(@scout). Your role" is in Scout's alone). The rows and the card are shot dark and light into
 * e2e/screenshots/dawgs (DAWG_SHOTS names another folder), named `handoff-…`.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

const ASK = "Get the notes for version 0.9 ready for Friday.";
const SCOUT_ASKED = "Find every change since 0.8 that someone who uses Tally would notice.";
const BISCUIT_ASKED = "Write the notes from the changes, one page, past tense.";
const SCOUT_ANSWER =
  "Nine changes people will notice. Three matter most: tips, currencies, refunds.";
const BISCUIT_ANSWER = "One page, in notes-0.9.md. It opens with tips.";
const REX_DONE = "The notes are ready. I checked every line against Scout's list.";
const BUILD = "Build it too, and open it on a clean account.";
const MOOSE_ASKED = "Build Tally 0.9, then open it on an account that has never had Tally.";
const MOOSE_ANSWER = "It builds and it opens. A new person sees one button.";
const REX_BUILT = "Moose built it, and it opens on a clean account.";

const lane = (handle: string) => ({ system: `(@${handle}). Your role` });

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    title: {
      match: { system: "short title" },
      replies: Array.from({ length: 20 }, () => ({ text: "Release notes" })),
    },
    scout: {
      match: lane("scout"),
      replies: [
        {
          toolCalls: [
            {
              name: "Write",
              arguments: { file_path: "changes.md", content: "Tips. Currencies. Refunds.\n" },
            },
          ],
        },
        { text: SCOUT_ANSWER },
      ],
    },
    biscuit: {
      match: lane("biscuit"),
      // Slow enough that its row, and the roster, are seen while it works.
      replies: [{ text: BISCUIT_ANSWER, pacing: { firstEventDelayMs: 9_000 } }],
    },
    moose: { match: lane("moose"), replies: [{ text: MOOSE_ANSWER }] },
    rex: {
      match: lane("rex"),
      replies: [
        {
          toolCalls: [
            { name: "DawgSend", arguments: { to: "scout", message: SCOUT_ASKED } },
            { name: "DawgSend", arguments: { to: "biscuit", message: BISCUIT_ASKED } },
          ],
        },
        { text: REX_DONE },
        { toolCalls: [{ name: "DawgSend", arguments: { to: "moose", message: MOOSE_ASKED } }] },
        { text: REX_BUILT },
      ],
    },
  },
};

let root: string;
let dataRoot: string;
let env: Record<string, string>;
let mock: ChildProcess | null = null;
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

/** `dawg dawgs …` on the test's data root, as the person would run it in a terminal. */
function dawgs(...args: string[]): string {
  return execFileSync(process.execPath, [dawgCli, "dawgs", ...args], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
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
async function folderOf(name: string): Promise<string> {
  const root = path.join(dataRoot, "dawgs");
  for (const id of await readdir(root)) {
    if (!id.startsWith("d-")) continue;
    const record = JSON.parse(await readFile(path.join(root, id, "dawg.json"), "utf8")) as {
      name?: string;
    };
    if (record.name === name) return path.join(root, id);
  }
  throw new Error(`No folder for ${name}`);
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
const log = () => main().getByRole("log", { name: "Transcript" });
const teammate = (name: string) => log().getByRole("article", { name: new RegExp(`^${name}: `) });

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  root = await mkdtemp(path.join(tmpdir(), "dawg-handoffs-real-"));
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
  // The team, made as the person would in a terminal. Rex may hand work to Scout and Biscuit.
  dawgs("new", "Rex", "--from", "lead");
  dawgs("new", "Scout", "--from", "researcher");
  dawgs("new", "Biscuit", "--from", "writer");
  dawgs("new", "Moose", "--from", "builder");
  dawgs("grant", "rex", "--dawg", "scout");
  dawgs("grant", "rex", "--dawg", "biscuit");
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

test("Rex hands work to Scout and Biscuit, and the rows show the work and the answers", async () => {
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await row("Rex").click();
  const field = page.getByRole("textbox", { name: "Message to Rex" });
  await field.fill(ASK);
  await field.press("Enter");

  // One line from Rex to both, a row each with what it was asked.
  await expect(log().getByText("Scout and Biscuit")).toBeVisible({ timeout: 30_000 });
  await expect(teammate("Scout").getByText(SCOUT_ASKED)).toBeVisible();
  await expect(teammate("Biscuit").getByText(BISCUIT_ASKED)).toBeVisible();
  // Scout answers first; Biscuit is still at work, and the roster says for whom.
  await expect(teammate("Scout").getByText(SCOUT_ANSWER)).toBeVisible({ timeout: 30_000 });
  await expect(teammate("Biscuit")).toHaveAccessibleName(/^Biscuit: (Working|Waiting)/);
  await expect(row("Biscuit")).toHaveAccessibleName(/Working for Rex/);
  await expect(row("Rex")).toHaveAccessibleName(/Waiting for Biscuit/);
  await shoot("handoff-30-working", "dark");

  await expect(teammate("Biscuit").getByText(BISCUIT_ANSWER)).toBeVisible({ timeout: 30_000 });
  await expect(log().getByText(REX_DONE)).toBeVisible({ timeout: 30_000 });
  await expect(teammate("Scout")).toHaveAccessibleName(/^Scout: Done in /);
  await expect(teammate("Biscuit")).toHaveAccessibleName(/^Biscuit: Done in /);
  await shoot("handoff-31-answers", "dark");

  // What Scout wrote is in its own home, not Rex's.
  expect(await readFile(path.join(await folderOf("Scout"), "home", "changes.md"), "utf8")).toBe(
    "Tips. Currencies. Refunds.\n",
  );
  await expect(readdir(path.join(await folderOf("Rex"), "home"))).resolves.not.toContain(
    "changes.md",
  );

  // The Tasks pane lists both.
  await page.getByRole("button", { name: /^Tasks/ }).click();
  const handed = page.getByRole("list", { name: "Handed to teammates" });
  await expect(handed.getByRole("listitem")).toHaveCount(2);

  // "Show work" opens Scout's run, which begins with Rex's words.
  await teammate("Scout").getByRole("button", { name: "Show Scout’s work" }).click();
  await expect(main().getByRole("heading", { name: "Scout’s work for Rex" })).toBeVisible();
  const asked = main().getByRole("article", { name: "Message from Rex" });
  await expect(asked.getByText(SCOUT_ASKED)).toBeVisible();
  await expect(main().getByText(SCOUT_ANSWER).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(log().getByText(REX_DONE)).toBeVisible();
  expect(problems).toEqual([]);
});

test("a teammate with no grant needs the person's yes, on the card", async () => {
  const field = page.getByRole("textbox", { name: "Message to Rex" });
  await field.fill(BUILD);
  await field.press("Enter");
  const card = main().getByRole("region", {
    // Names need not be unique, so the card names each dawg by its handle too (review).
    name: "Permission needed: Let Rex (@rex) hand work to Moose (@moose)?",
  });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText(MOOSE_ASKED)).toBeVisible();
  await expect(row("Rex")).toHaveAccessibleName(/hand work to Moose/);
  await shoot("handoff-32-card", "light");

  // Allowed once, with the keyboard: the grant is not kept.
  await card.getByRole("button", { name: /Allow once/ }).focus();
  await page.keyboard.press("Enter");
  await expect(log().getByText("You let Rex hand work to Moose, this once")).toBeVisible();
  await expect(teammate("Moose").getByText(MOOSE_ANSWER)).toBeVisible({ timeout: 30_000 });
  await expect(log().getByText(REX_BUILT)).toBeVisible({ timeout: 30_000 });
  const record = JSON.parse(
    await readFile(path.join(await folderOf("Rex"), "dawg.json"), "utf8"),
  ) as { grants: { dawgs: string[] } };
  expect(record.grants.dawgs).toHaveLength(2);
  await shoot("handoff-33-after-card", "light");
  expect(problems).toEqual([]);
});
