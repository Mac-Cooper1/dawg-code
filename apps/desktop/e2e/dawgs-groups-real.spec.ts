/**
 * Group chats in the Dawgs tab (Phase 6, milestone 8) on the real engine, against the scripted mock
 * model server (`packages/mock-model`). Three dawgs are made with `dawg dawgs` before the app
 * starts; the person makes a group chat of them from "New group chat" and asks something that names
 * nobody. The lead answers under its name, having written a note in its own home on the way, and
 * "Show work" opens its member session: what was said in the group chat, then its call.
 *
 * Each dawg's requests reach the model with its own system message, so a lane per dawg answers it
 * ("(@rex). Your role" is in Rex's alone). Shot dark and light into e2e/screenshots/dawgs
 * (DAWG_SHOTS names another folder), named `group-real-…`.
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

const ASK = "What could trip people up when they move to 0.9?";
const REX_ANSWER = "The new CSV import is the one to watch. I put what I found in risks.md.";

const lane = (handle: string) => ({ system: `(@${handle}). Your role` });

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    title: {
      match: { system: "short title" },
      replies: Array.from({ length: 20 }, () => ({ text: "Release 0.9" })),
    },
    rex: {
      match: lane("rex"),
      replies: [
        {
          toolCalls: [
            {
              name: "Write",
              arguments: { file_path: "risks.md", content: "The CSV import's date order.\n" },
            },
          ],
        },
        { text: REX_ANSWER },
      ],
    },
    // Nobody but the lead is named: these never speak.
    scout: { match: lane("scout"), replies: [{ text: "pass" }] },
    biscuit: { match: lane("biscuit"), replies: [{ text: "pass" }] },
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

async function setAppearance(theme: ResolvedTheme): Promise<void> {
  await page.evaluate(
    (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
}

/** The window in both themes, ending in dark. */
async function shoot(name: string): Promise<void> {
  for (const theme of ["light", "dark"] as const) {
    await setAppearance(theme);
    await page.screenshot({
      path: path.join(shotDir, `${name}-${theme}.png`),
      animations: "disabled",
    });
  }
}

/** A dawg's folder, found by its name in its record. */
async function folderOf(name: string): Promise<string> {
  const folder = path.join(dataRoot, "dawgs");
  for (const id of await readdir(folder)) {
    if (!id.startsWith("d-")) continue;
    const record = JSON.parse(await readFile(path.join(folder, id, "dawg.json"), "utf8")) as {
      name?: string;
    };
    if (record.name === name) return path.join(folder, id);
  }
  throw new Error(`No folder for ${name}`);
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const log = () => main().getByRole("log", { name: "Transcript" });
const said = (name: string) => log().getByRole("article", { name: `${name} said` });

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  root = await mkdtemp(path.join(tmpdir(), "dawg-groups-real-"));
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
  dawgs("new", "Rex", "--from", "lead");
  dawgs("new", "Scout", "--from", "researcher");
  dawgs("new", "Biscuit", "--from", "writer");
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
  await setAppearance("dark");
});

test.afterAll(async () => {
  await app?.close();
  app = null;
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

test("a group chat made, a message answered by the lead, and its work opened", async () => {
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await sidebar().getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /^New group chat/ }).click();
  const form = page.getByRole("form", { name: "New group chat" });
  await form.getByRole("textbox", { name: "Name" }).fill("Release 0.9");
  const who = form.getByRole("group", { name: "Who is in it" });
  for (const name of ["Rex", "Scout", "Biscuit"]) {
    await who.getByRole("button", { name: new RegExp(`^${name}`) }).click();
  }
  await form.getByRole("button", { name: "Start Release 0.9" }).click();
  await expect(main().getByRole("heading", { name: "Release 0.9 is ready" })).toBeVisible({
    timeout: 20_000,
  });
  // Made by the engine, as the person's: a record under the data root.
  await expect(readdir(path.join(dataRoot, "dawgs", "groups"))).resolves.toHaveLength(1);

  const field = page.getByRole("textbox", { name: "Message to Release 0.9" });
  await field.fill(ASK);
  await field.press("Enter");
  await expect(said("Rex")).toContainText(REX_ANSWER, { timeout: 60_000 });
  await expect(said("Rex").getByText("Lead", { exact: true })).toBeVisible();
  // Nobody else was named, so nobody else spoke.
  await expect(said("Scout")).toHaveCount(0);
  await expect(said("Biscuit")).toHaveCount(0);
  // What Rex wrote is in its own home.
  expect(await readFile(path.join(await folderOf("Rex"), "home", "risks.md"), "utf8")).toBe(
    "The CSV import's date order.\n",
  );
  await shoot("group-real-20-answer");

  // "Show work" opens Rex's member session: what was said, then its call.
  await said("Rex").getByRole("button", { name: "Show Rex’s work" }).click();
  await expect(main().getByRole("heading", { name: "Rex’s work in Release 0.9" })).toBeVisible();
  const lines = main().getByRole("region", { name: "What was said in Release 0.9" });
  await expect(lines).toContainText(ASK, { timeout: 20_000 });
  await expect(main().getByText("risks.md").first()).toBeVisible();
  await shoot("group-real-21-work");
  await page.keyboard.press("Escape");
  await expect(said("Rex")).toHaveCount(1);
  expect(problems).toEqual([]);
});
