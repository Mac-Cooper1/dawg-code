/**
 * Jobs that start on an event (Phase 6, milestone 18) on the real engine, against the scripted mock
 * model server (`packages/mock-model`). Rex is made with `dawg dawgs` before the app starts, and given
 * a folder to read. The person asks Rex to tell them when something lands there: Rex calls
 * `CronCreate` with `folder`, the engine raises the card with the folder written out, and nothing is
 * kept or watched until the person's yes. Then a file is added in that folder, with no chat at work,
 * and the run it starts shows in Activity under the job's name, with what happened apart from the
 * prompt. In dark, then again in light with a second file. Last, with a watch command that leaves a
 * child in a session of its own, as a daemon is: the Quit question counts it as a job, and quitting
 * leaves neither; `dawg dawgs host` takes it over once dawg-code has closed, and dawg-code takes it
 * back; and the Mac shutting down leaves nothing of it.
 *
 * The card, Jobs and the report are shot in both themes into e2e/screenshots/dawgs (DAWG_SHOTS names
 * another folder), named `triggers-real-…`.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
import type { AwayStubs } from "../src/main/away/system.ts";
import type { PreloadApi, ResolvedTheme } from "../src/shared/bridge.ts";
import { closeUnasked } from "./quit.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");
const dawgCli = path.join(repoRoot, "packages", "cli", "src", "main.ts");
const shotDir = process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };
type WithStubs = { __dawgAway: AwayStubs };

const ASK = "When something new lands in ~/notes, tell me what matters.";
const PROMPT = "Read what is new in ~/notes. Say in three lines what matters, and what needs me.";
const SAID = "It is in my Jobs. I will tell you when something lands there.";
const ANSWERS = [
  "One note is new: the plan for 0.10. It needs you to choose a date.",
  "One more note is new: the budget. Nothing in it needs you.",
];

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    title: {
      match: { system: "short title" },
      replies: Array.from({ length: 20 }, () => ({ text: "New notes" })),
    },
    rex: {
      match: { system: "(@rex). Your role" },
      replies: [
        {
          toolCalls: [
            {
              name: "CronCreate",
              arguments: { folder: "~/notes", prompt: PROMPT, name: "New notes" },
            },
          ],
        },
        { text: SAID },
        // The runs the two files start, which are Rex's too.
        ...ANSWERS.map((text) => ({ text })),
      ],
    },
  },
};

let root: string;
let notes: string;
let dataRoot: string;
let env: Record<string, string>;
let mock: ChildProcess | null = null;
let host: ChildProcess | null = null;
let serverUrl: string;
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

/** Rex's folder in the data root. */
async function rexFolder(): Promise<string> {
  const folder = path.join(dataRoot, "dawgs");
  const id = (await readdir(folder)).find((name) => name.startsWith("d-"));
  if (id === undefined) throw new Error("No dawg");
  return path.join(folder, id);
}

/** Rex's jobs that start on an event, as its folder keeps them. */
async function triggersOnDisk(): Promise<{ id: string; event: unknown; job: { name: string } }[]> {
  const raw = await readFile(path.join(await rexFolder(), "jobs.json"), "utf8").catch(() => null);
  return raw === null ? [] : (JSON.parse(raw).triggers ?? []);
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
const tab = (name: string) => main().getByRole("tab", { name });
const job = (name: string) => main().getByRole("article", { name });

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  root = await mkdtemp(path.join(tmpdir(), "dawg-triggers-real-"));
  dataRoot = path.join(root, "data");
  const home = path.join(root, "home");
  notes = path.join(home, "notes");
  await mkdir(notes, { recursive: true });
  await writeFile(path.join(notes, "old.md"), "An old note.\n");
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  serverUrl = await startMockServer(scriptFile);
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
  // What a watch command left running is stopped only in here (packages/engine/src/sandbox/marks.ts).
  env.DAWG_TEST_STOP_WITHIN = await realpath(root);
  env.DAWG_TEST_SERVER_URL = serverUrl;
  dawgs("new", "Rex", "--from", "lead");
  dawgs("grant", "rex", "--folder", notes);
  await launch();
  await setAppearance("dark");
});

async function quit(): Promise<void> {
  await closeUnasked(app);
  app = null;
}

async function launch(): Promise<void> {
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900);
  });
}

test.afterAll(async () => {
  host?.kill("SIGKILL");
  await quit();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  problems.length = 0;
});

test("Rex asks for a job that starts on a folder, and only the person's yes makes it", async () => {
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await row("Rex").click();
  const field = page.getByRole("textbox", { name: "Message to Rex" });
  await field.fill(ASK);
  await field.press("Enter");
  const card = main().getByRole("region", {
    name: "Permission needed: Rex wants to run this when something changes in ~/notes",
  });
  await expect(card).toBeVisible({ timeout: 30_000 });
  // The folder is written out whole, by its real path.
  await expect(card.getByRole("region", { name: "The folder it watches" })).toHaveText(
    await realpath(notes),
  );
  await expect(card.getByRole("region", { name: "The prompt each run is given" })).toContainText(
    PROMPT,
  );
  await expect(card).toContainText("What changes there while dawg-code is closed is not seen");
  await expect(row("Rex")).toHaveAccessibleName(/a new job/);
  expect(await triggersOnDisk()).toEqual([]);
  await shoot("triggers-real-40-card", "dark");

  await card.getByRole("button", { name: /^Make the job/ }).click();
  await expect(
    main().getByText("You made the job New notes, when something changes in ~/notes"),
  ).toBeVisible();
  await expect(main().getByText(SAID)).toBeVisible({ timeout: 30_000 });
  expect(await triggersOnDisk()).toMatchObject([
    { event: { kind: "folder", own: false }, job: { name: "New notes" } },
  ]);
  await main().getByRole("button", { name: "Open Jobs" }).click();
  const made = job("New notes");
  await expect(made).toContainText("When something changes in ~/notes");
  // Watched within a look or two of the yes.
  await expect(made).toContainText(/Watching\s*Yes/, { timeout: 15_000 });
  await expect(made).toContainText("Not run yet");
  await expect(made.getByRole("button", { name: "Change the schedule" })).toHaveCount(0);
  expect(problems).toEqual([]);
});

for (const [index, theme] of (["dark", "light"] as const).entries()) {
  test(`a file added there starts a run, and its report shows under the job's name (${theme})`, async () => {
    // The run waits for half a minute of quiet after the chat's turn: coding comes first.
    test.setTimeout(180_000);
    await setAppearance(theme);
    await tab("Jobs").click();
    const made = job("New notes");
    await expect(made).toContainText(/Watching\s*Yes/);
    const name = index === 0 ? "plan-0.10.md" : "budget.md";
    await writeFile(path.join(notes, name), "Something new.\n");
    const answer = ANSWERS[index] as string;
    await expect
      .poll(async () => (await triggersOnDisk())[0], { timeout: 60_000 })
      .toMatchObject({ fireCount: index + 1 });
    const open = made.getByRole("button", { name: "Open the report" });
    await expect(open).toBeVisible({ timeout: 90_000 });
    await expect(made).toContainText(/Started by itself\s*(Today|Yesterday), \d\d:\d\d/);
    if (index === 0) await shoot("triggers-real-41-jobs", "dark");
    await open.click();
    await expect(main().getByRole("region", { name: "Report: Finished" })).toBeVisible();
    await expect(main()).toContainText("From the job New notes, when something changes in ~/notes");
    await expect(main().getByText(answer).first()).toBeVisible({ timeout: 30_000 });
    // What happened stands apart from the prompt, and names only what is new.
    const happened = main().getByRole("region", { name: "What happened" });
    await expect(happened).toContainText(`added: ${name}`);
    await expect(happened).not.toContainText("old.md");
    const runs = main().getByRole("navigation", { name: "Rex’s runs" });
    await expect(runs.getByRole("button", { name: /^New notes/ }).first()).toContainText("Trigger");
    await page.screenshot({
      path: path.join(shotDir, `triggers-real-42-report-${theme}.png`),
      animations: "disabled",
    });
    expect(problems).toEqual([]);
  });
}

/** Whether a process is there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A command that says its process id, and that of a child in a session of its own, then goes on. */
const WATCHES = `perl -MPOSIX -e 'fork and exit; setsid; fork and exit; close STDOUT; close STDERR; open F, ">>", "pids"; print F "$$\\n"; close F; sleep 600'; echo $$ >> pids; sleep 600`;

/** The two processes of the command's `n`th start, once both are there. */
async function started(n: number): Promise<number[]> {
  const file = path.join(await rexFolder(), "home", "pids");
  const pids = async () =>
    (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  await expect.poll(async () => (await pids()).length, { timeout: 60_000 }).toBe(n * 2);
  return (await pids()).slice(-2);
}

const left = (pids: number[]) => expect.poll(() => pids.filter(alive), { timeout: 20_000 });

/** What macOS or the menu asks of the app: the Quit question may answer first. */
const pressQuit = () =>
  app?.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {}) ?? Promise.resolve();

test.describe("a watch command, whatever way dawg-code goes", () => {
  test.skip(process.platform !== "darwin", "The app's sandbox is macOS's here");
  test.setTimeout(180_000);

  test("is counted when the person quits, which leaves nothing of it, nor a child that left its group", async () => {
    // "Pause on battery" off: the terminal's host further on never reads this Mac's power.
    await page.evaluate(() =>
      (window as PreloadWindow).dawgPreload?.settings.update({ pauseOnBattery: false }),
    );
    await quit();
    // As the person's yes to its card would have kept it.
    const file = path.join(await rexFolder(), "jobs.json");
    const jobs = JSON.parse(await readFile(file, "utf8")) as {
      triggers: Record<string, unknown>[];
    };
    jobs.triggers.push({
      ...jobs.triggers[0],
      id: "0a0b0c0d",
      event: { kind: "command", command: WATCHES },
      job: { name: "Builds", paused: false, lastRunId: null },
      lastFiredAt: null,
      fireCount: 0,
    });
    await writeFile(file, JSON.stringify(jobs), { mode: 0o600 });
    await launch();
    const pids = await started(1);
    expect(pids.map(alive)).toEqual([true, true]);

    await pressQuit();
    const asked = page.getByRole("alertdialog", { name: "Quit dawg-code?" });
    await expect(asked).toContainText(
      "no job runs until you open dawg-code again: two are set, for Rex.",
      { ignoreCase: true, timeout: 30_000 },
    );
    expect(pids.map(alive)).toEqual([true, true]);
    const closed = app?.waitForEvent("close");
    await asked
      .getByRole("button", { name: "Quit" })
      .click()
      .catch(() => {});
    await closed;
    app = null;
    await left(pids).toEqual([]);
  });

  test("goes on when dawg-code is opened again, to the terminal's host once it has closed, and back", async () => {
    await launch();
    const first = await started(2);
    await quit();
    await left(first).toEqual([]);

    const terminal = spawn(process.execPath, [dawgCli, "dawgs", "host", "--endpoint", serverUrl], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    host = terminal;
    const ended = new Promise<number | null>((resolve) => terminal.once("close", resolve));
    const theirs = await started(3);

    // dawg-code beside it watches nothing, says who does, and leaves the terminal's alone.
    await launch();
    await page.getByRole("button", { name: /^Dawgs/ }).click();
    await row("Rex").click();
    await tab("Jobs").click();
    const builds = job("Builds");
    await expect(builds).toContainText("Another process runs the dawgs' work now", {
      timeout: 30_000,
    });
    await expect(builds).toContainText(/Watching\s*Not now/);
    expect(theirs.map(alive)).toEqual([true, true]);

    // Ctrl-C there: its own stop with it, and dawg-code starts the command again.
    terminal.kill("SIGINT");
    expect(await ended).toBe(130);
    host = null;
    expect(theirs.filter(alive)).toEqual([]);
    const back = await started(4);
    await expect(builds).toContainText(/Watching\s*Yes/, { timeout: 30_000 });
    expect(back.map(alive)).toEqual([true, true]);
    expect(problems).toEqual([]);
  });

  test("leaves nothing when the Mac shuts down, which is not held up for it", async () => {
    const file = path.join(await rexFolder(), "home", "pids");
    const pids = (await readFile(file, "utf8")).split("\n").filter(Boolean).map(Number).slice(-2);
    expect(pids.map(alive)).toEqual([true, true]);
    const closed = app?.waitForEvent("close");
    await app
      ?.evaluate(({ app: electronApp }) => {
        (globalThis as unknown as WithStubs).__dawgAway.shutDown();
        electronApp.quit();
      })
      .catch(() => {});
    await closed;
    app = null;
    await left(pids).toEqual([]);
  });
});
