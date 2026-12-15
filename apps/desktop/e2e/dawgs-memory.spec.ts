/**
 * A dawg's memory in the tab (Phase 6, milestone 5) on the real engine, against the scripted mock
 * model server (`packages/mock-model`):
 *
 * - a dawg is told a fact, writes it in its index, and its chat says "Remembered"; the app quits
 *   and starts again, the line is still there, and a new chat's prompt holds the fact; Undo on the
 *   line takes it out of MEMORY.md and out of the Memory view;
 * - the person edits the index and About you in the Memory view, and a new chat's prompt has both.
 *
 * The model's replies prove what its prompt held: a lane answers only when the system message has
 * the text (`match.system`), and another answers otherwise.
 *
 * The first run is dark, the relaunch light. Screenshots go to e2e/screenshots/dawgs (DAWG_SHOTS
 * names another folder), named `real-memory-…`.
 */
import { type ChildProcess, spawn } from "node:child_process";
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
const shotDir = process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

const FACT = "You want release notes in the past tense.";
const TELL = "Remember this: release notes go in the past tense. (kw-tell)";
const TOLD = "Noted. Past tense from now on.";
const RECALL = "Which tense do I want for release notes? (kw-recall)";
const RECALLED = "The past tense, as you told me.";
const NOT_RECALLED = "I have no note of that.";
const INDEX_EDIT = "You ship on Fridays, before noon.";
const ABOUT_EDIT = "I make Tally, an app that splits a bill.";
const CHECK = "When do I ship, and what do I make? (kw-check)";
const CHECKED = "Fridays before noon, and Tally.";
const NOT_CHECKED = "I do not know that yet.";

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    title: {
      match: { system: "short title" },
      replies: Array.from({ length: 8 }, () => ({ text: "Release notes" })),
    },
    tell: {
      match: { bodyIncludes: "kw-tell" },
      replies: [
        {
          toolCalls: [
            {
              name: "Write",
              arguments: { file_path: "../memory/MEMORY.md", content: `- ${FACT}\n` },
            },
          ],
        },
        { text: TOLD },
      ],
    },
    // Answers only when the new chat's prompt holds the fact the first chat wrote down.
    recalled: {
      match: { system: "release notes in the past tense", bodyIncludes: "kw-recall" },
      replies: [{ text: RECALLED }],
    },
    notRecalled: { match: { bodyIncludes: "kw-recall" }, replies: [{ text: NOT_RECALLED }] },
    // Answers only when the prompt holds both of the person's edits.
    checked: {
      match: { system: ABOUT_EDIT, bodyIncludes: INDEX_EDIT },
      replies: [{ text: CHECKED }],
    },
    notChecked: { match: { bodyIncludes: "kw-check" }, replies: [{ text: NOT_CHECKED }] },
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

const index = async (name: string) =>
  readFile(path.join((await folderOf(name)).folder, "memory", "MEMORY.md"), "utf8").catch(() => "");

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
const tab = (name: string) => page.getByRole("tab", { name: new RegExp(`^${name}`) });
const book = (title: string) => page.getByRole("region", { name: title });
const rail = () => page.getByRole("complementary", { name: "Recent changes" });
const notes = (name: string) => page.getByRole("navigation", { name: `${name}’s notes` });

async function say(name: string, words: string, reply: string): Promise<void> {
  const field = page.getByRole("textbox", { name: `Message to ${name}` });
  await field.fill(words);
  await field.press("Enter");
  await expect(log().getByText(words)).toBeVisible();
  await expect(log().getByText(reply)).toBeVisible({ timeout: 30_000 });
}

/** A new chat with the dawg, from the Chat view's menu. */
async function newChat(name: string): Promise<void> {
  await tab("Chat").click();
  await page.getByRole("button", { name: `${name}’s chats` }).click();
  await page.getByRole("menuitem", { name: "New chat" }).click();
  await expect(main().getByRole("heading", { name: `A new chat with ${name}` })).toBeVisible();
}

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  root = await mkdtemp(path.join(tmpdir(), "dawg-dawgs-memory-"));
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
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  problems.length = 0;
});

test("a dawg told a fact writes it down, and its chat says Remembered", async () => {
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await expect(main().getByRole("heading", { name: "Who do you need first?" })).toBeVisible();
  await main()
    .getByRole("button", { name: /^Writer/ })
    .first()
    .click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Biscuit");
  await page.getByRole("button", { name: "Make Biscuit" }).click();
  await expect(main().getByRole("heading", { name: "Biscuit is ready" })).toBeVisible();
  await say("Biscuit", TELL, TOLD);
  await expect(log().getByText("Remembered")).toBeVisible();
  // The call's own line names the file's text too: the Remembered line has the fact alone.
  await expect(log().getByText(FACT, { exact: true })).toBeVisible();
  await expect(log().getByRole("button", { name: `Undo: ${FACT}` })).toBeVisible();
  expect(await index("Biscuit")).toContain(FACT);
  await shoot("real-memory-30-remembered", "dark");
  // The Memory view has it, and says where it was made.
  await tab("Memory").click();
  await expect(book("Always in mind").getByText(FACT)).toBeVisible();
  await expect(rail().getByRole("listitem")).toHaveCount(1);
  await expect(rail().getByRole("listitem")).toContainText(`Added ${FACT}`);
  await expect(rail().getByRole("listitem")).toContainText("In the main chat");
  await shoot("real-memory-31-view", "dark");
  await tab("Chat").click();
  expect(problems).toEqual([]);
});

test("after a quit and a start, the line is there, and a new chat's prompt holds the fact", async () => {
  await setAppearance("light");
  const biscuit = await folderOf("Biscuit");
  await savedAs({ shown: true, dawgId: biscuit.id });
  await quit();
  await launch();
  await expect(row("Biscuit")).toBeVisible();
  // The window comes back to Biscuit, on whichever of its pages it showed last.
  await tab("Chat").click();
  await expect(log().getByText(TELL)).toBeVisible();
  await expect(log().getByText("Remembered")).toBeVisible();
  // The call's own line names the file's text too: the Remembered line has the fact alone.
  await expect(log().getByText(FACT, { exact: true })).toBeVisible();
  await newChat("Biscuit");
  await say("Biscuit", RECALL, RECALLED);
  await expect(log().getByText(NOT_RECALLED)).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("Undo on the line takes the fact out of the file and the Memory view", async () => {
  await page.getByRole("button", { name: "Biscuit’s chats" }).click();
  await page.getByRole("menuitemradio", { name: "Main chat" }).click();
  await expect(log().getByText(TELL)).toBeVisible();
  await log()
    .getByRole("button", { name: `Undo: ${FACT}` })
    .click();
  await expect(log().getByText("Forgotten")).toBeVisible();
  await expect(log().getByRole("button", { name: `Remember it again: ${FACT}` })).toBeVisible();
  await expect.poll(() => index("Biscuit")).not.toContain(FACT);
  await shoot("real-memory-32-forgotten", "light");
  await tab("Memory").click();
  await expect(book("Always in mind").getByText(FACT)).toHaveCount(0);
  await expect(rail().getByRole("button", { name: `Put it back: ${FACT}` })).toBeVisible();
  await shoot("real-memory-33-view-undone", "light");
  expect(problems).toEqual([]);
});

test("the person edits the index and About you, and the next chat's prompt has both", async () => {
  await notes("Biscuit").getByRole("button", { name: "Always in mind" }).click();
  await page.getByRole("button", { name: "Edit Always in mind" }).click();
  const field = page.getByRole("textbox", { name: "The text of Always in mind" });
  await field.fill(`# You\n- ${INDEX_EDIT}\n`);
  await page.getByRole("button", { name: "Save the notes" }).click();
  await expect(book("Always in mind").getByText(INDEX_EDIT)).toBeVisible();
  await expect(rail().getByRole("listitem").first()).toContainText("By you");
  await expect.poll(() => index("Biscuit")).toContain(INDEX_EDIT);

  await notes("Biscuit").getByRole("button", { name: "About you" }).click();
  await page.getByRole("button", { name: "Edit About you" }).click();
  await page.getByRole("textbox", { name: "The text of About you" }).fill(`- ${ABOUT_EDIT}\n`);
  await shoot("real-memory-34-about-edit", "light");
  await page.getByRole("button", { name: "Save the notes" }).click();
  await expect(book("About you").getByText(ABOUT_EDIT)).toBeVisible();
  const about = () => readFile(path.join(dataRoot, "dawgs", "ABOUT.md"), "utf8").catch(() => "");
  await expect.poll(about).toContain(ABOUT_EDIT);

  await newChat("Biscuit");
  await say("Biscuit", CHECK, CHECKED);
  await expect(log().getByText(NOT_CHECKED)).toHaveCount(0);
  expect(problems).toEqual([]);
});
