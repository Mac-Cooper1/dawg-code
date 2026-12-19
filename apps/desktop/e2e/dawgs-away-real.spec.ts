/**
 * Phase 6, milestone 16, on the real engine with the scripted model, dark and light: with "Keep
 * dawgs working" on, Quit leaves the runner working, so a message left in an inbox after it runs
 * and reports, with a notification and no window. "Quit completely" while a run works asks, ends
 * the run as stopped, keeps the message that waits, lets go of the dawgs' host lock and leaves no
 * process. Then `dawg dawgs host` in a terminal does the work; dawg-code, opened beside it, says so
 * in Settings and takes the work over once it stops. Neither runs while the other does.
 *
 * And Rex's jobs (milestone 15): one fires while only the menu bar item is there; "Quit completely"
 * while a job's run works counts the jobs in its question, and ends the run as stopped, its job
 * going on at its next time; and dawg-code opened at login, with no window, runs the one that was
 * due while it was closed. Their times are written into Rex's `jobs.json`, as if hours had passed.
 *
 * Messages are left by the command line, as a person or a script would. The menu bar item and
 * the power are main's stand-ins, notifications are recorded, and "Pause on battery" is turned off
 * in the app first, which the terminal's host follows: it never reads this Mac's power.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
import type { AwayStubs } from "../src/main/away/system.ts";
import type { PreloadApi, ResolvedTheme } from "../src/shared/bridge.ts";
import { leftOver, processesOf } from "./processes.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");
const dawgCli = path.join(repoRoot, "packages", "cli", "src", "main.ts");
const shotDir =
  process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs-away");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };
type WithStubs = { __dawgAway: AwayStubs };
type Recorder = { e2eRecorded: { title: string; body: string; windows: number }[] };

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    after: { match: { bodyIncludes: "kw-after" }, replies: [{ text: "The notes are in order." }] },
    // Its reply never ends: the run is at work until dawg-code quits.
    long: {
      match: { bodyIncludes: "kw-long" },
      replies: [{ text: "Counting", fault: { type: "stall", afterEvents: 1 } }],
    },
    later: { match: { bodyIncludes: "kw-later" }, replies: [{ text: "Done from a terminal." }] },
    morning: { match: { bodyIncludes: "kw-morning" }, replies: [{ text: "Nothing new today." }] },
    endless: {
      match: { bodyIncludes: "kw-endless" },
      replies: [{ text: "Reading", fault: { type: "stall", afterEvents: 1 } }],
    },
    // Slow to begin, so the test is there to record its notification.
    login: {
      match: { bodyIncludes: "kw-login" },
      replies: [{ text: "Done at login.", pacing: { firstEventDelayMs: 6_000 } }],
    },
  },
};

let root: string;
let dataRoot: string;
let env: Record<string, string>;
let serverUrl: string;
let mock: ChildProcess | null = null;
let host: ChildProcess | null = null;
let app: ElectronApplication;
let page: Page;
/** Whether the app under test is open: one that quit can be asked nothing. */
let running = false;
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
    child.once("exit", (code) => reject(new Error(`The mock model server exited (${code})`)));
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).once("line", (line) =>
      resolve((JSON.parse(line) as { baseUrl: string }).baseUrl),
    );
  });
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `dawg …` on the test's data root; `said` resolves with what it printed so far. */
function dawg(args: string[]): { child: ChildProcess; stdout: () => string; ended: Promise<Ran> } {
  const child = spawn(process.execPath, [dawgCli, ...args], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += String(chunk);
  });
  const ended = new Promise<Ran>((resolve) =>
    child.once("close", (code) => resolve({ code, stdout, stderr })),
  );
  return { child, stdout: () => stdout, ended };
}

async function send(message: string): Promise<void> {
  const sent = await dawg(["dawgs", "send", "rex", message]).ended;
  expect(sent, sent.stderr).toMatchObject({ code: 0 });
}

/** Starts dawg-code; by the login item, it opens with no window. */
async function launch(theme: ResolvedTheme, atLogin = false): Promise<void> {
  app = await electron.launch({
    args: [appDir],
    cwd: appDir,
    env: atLogin ? { ...env, DAWG_TEST_OPENED_AT_LOGIN: "1" } : env,
    timeout: 60_000,
  });
  running = true;
  if (!atLogin) {
    page = await app.firstWindow();
    watch(page);
  }
  await app.evaluate(({ BrowserWindow, Notification }) => {
    const recorded: unknown[] = [];
    (globalThis as unknown as { e2eRecorded: unknown[] }).e2eRecorded = recorded;
    Notification.prototype.show = function (this: Notification & { body: string }) {
      const windows = BrowserWindow.getAllWindows().length;
      recorded.push({ title: this.title, body: this.body, windows });
    };
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900);
  });
  if (!atLogin) await setAppearance(theme);
}

async function setAppearance(theme: ResolvedTheme): Promise<void> {
  await page.evaluate(
    (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
}

function watch(next: Page): void {
  next.on("pageerror", (error) => problems.push(String(error)));
  next.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
}

const windows = () =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length).catch(() => -1);
const toggle = (name: string) => page.getByRole("switch", { name });

async function openSettings(): Promise<void> {
  await page.getByRole("button", { name: /^Dawgs(,|$)/ }).click();
  await page.getByRole("button", { name: "All dawgs" }).click();
  await page.getByRole("main").getByRole("button", { name: "Dawgs settings" }).click();
  await expect(page.getByRole("heading", { name: "Working while you are away" })).toBeVisible();
}

/** Rex's folder in the data root. */
async function rexFolder(): Promise<string> {
  const names = await readdir(path.join(dataRoot, "dawgs"));
  return path.join(dataRoot, "dawgs", names.find((name) => name.startsWith("d-")) as string);
}

interface Line {
  asked: string;
  run: { job?: { name: string } };
  report: { outcome: string; answer: string | null; why: string | null };
}

/** How the run asked for with these words ended, or null while it has not. */
async function reportOf(words: string): Promise<Line["report"] | null> {
  const file = path.join(await rexFolder(), "activity.jsonl");
  const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const found = lines
    .map((line) => JSON.parse(line) as Line)
    .filter((one) => one.asked.includes(words));
  // One message, one run, whoever ran it.
  expect(found.length).toBeLessThan(2);
  return found[0]?.report ?? null;
}

const inbox = async () =>
  (await readdir(path.join(await rexFolder(), "inbox")).catch(() => [] as string[])).filter(
    (name) => /^\d{15}-r-/.test(name),
  );

const HOUR = 60 * 60_000;

/** A job of Rex's as the person approved it, daily, due an hour ago or (`due` false) in 23 hours. */
function dailyJob(id: string, name: string, prompt: string, due: boolean) {
  const at = new Date(Date.now() - HOUR);
  at.setSeconds(0, 0);
  const time = at.getTime() + (due ? 0 : 24 * HOUR);
  return {
    id,
    cron: `${at.getMinutes()} ${at.getHours()} * * *`,
    prompt,
    recurring: true,
    createdAt: at.getTime() - 48 * HOUR,
    sessionId: null,
    slot: time,
    nextFireAt: time,
    lastFiredAt: null,
    fireCount: 0,
    humanSchedule: "every day",
    expiresAt: null,
    mode: "default",
    job: { name, paused: false, lastRunId: null, caughtUp: null },
  };
}
type Job = ReturnType<typeof dailyJob>;

async function jobsOnDisk(): Promise<Job[]> {
  const raw = await readFile(path.join(await rexFolder(), "jobs.json"), "utf8").catch(() => null);
  return raw === null ? [] : (JSON.parse(raw) as { tasks: Job[] }).tasks;
}

/** Rex's jobs as given, in one step, as the engine writes them. */
async function setJobs(tasks: readonly Job[]): Promise<void> {
  const folder = await rexFolder();
  const file = path.join(folder, "jobs.json");
  await writeFile(
    `${file}.new`,
    JSON.stringify({ version: 1, folder: path.basename(folder), tasks }),
  );
  await rename(`${file}.new`, file);
}

const recorded = () => app.evaluate(() => (globalThis as unknown as Recorder).e2eRecorded);

/** "Quit completely" in the menu bar item's menu: the question, in a window that opens for it. */
async function quitCompletely() {
  await app.evaluate(() => (globalThis as unknown as WithStubs).__dawgAway.tray.click());
  const opened = app.waitForEvent("window");
  await app.evaluate(() =>
    (globalThis as unknown as WithStubs).__dawgAway.tray.choose("Quit completely"),
  );
  page = await opened;
  watch(page);
  return page.getByRole("alertdialog", { name: "Quit dawg-code completely?" });
}

/** Answers Quit, and waits until the app and every process it started are gone. */
async function quitsWholly(asked: Locator): Promise<void> {
  const before = processesOf(app.process().pid as number, dataRoot);
  expect(before.length).toBeGreaterThan(1);
  const closed = app.waitForEvent("close");
  await asked
    .getByRole("button", { name: "Quit" })
    .click()
    .catch(() => {});
  await closed;
  running = false;
  await expect.poll(() => leftOver(before, dataRoot), { timeout: 20_000 }).toEqual([]);
}

const lockFile = () => path.join(dataRoot, "dawgs", "host.lock");
/** Which kind of process holds the dawgs' host lock; null when none does. */
async function heldBy(): Promise<string | null> {
  const text = await readFile(lockFile(), "utf8").catch(() => null);
  return text === null || text === "" ? null : ((JSON.parse(text) as { by: string }).by ?? null);
}

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
});
test.beforeEach(() => {
  problems.length = 0;
});
test.afterEach(() => {
  expect(problems).toEqual([]);
});

for (const theme of ["dark", "light"] as const) {
  test.describe(`dawgs at work with no window, on the real engine (${theme})`, () => {
    test.beforeAll(async () => {
      root = await mkdtemp(path.join(tmpdir(), "dawg-away-real-"));
      dataRoot = path.join(root, "data");
      await mkdir(path.join(root, "home"));
      const scriptFile = path.join(root, "script.json");
      await writeFile(scriptFile, JSON.stringify(SCRIPT));
      serverUrl = await startMockServer(scriptFile);
      env = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) env[key] = value;
      }
      for (const name of ["ELECTRON_RENDERER_URL", "DAWG_ENGINE", "DAWG_MOCK_SPEED"]) {
        delete env[name];
      }
      delete env.DAWG_MOCK_DAWGS;
      env.DAWG_HOME = dataRoot;
      env.HOME = path.join(root, "home");
      env.DAWG_TEST_SERVER_URL = serverUrl;
      const about = ["--role", "Researcher", "--description", "Finds and reads sources."];
      const made = await dawg(["dawgs", "new", "Rex", ...about]).ended;
      expect(made, made.stderr).toMatchObject({ code: 0 });
      await launch(theme);
    });

    test.afterAll(async () => {
      host?.kill("SIGKILL");
      host = null;
      if (running) {
        await app
          .evaluate(() => (globalThis as unknown as WithStubs).__dawgAway.letQuit())
          .catch(() => {});
        await app.close().catch(() => {});
      }
      mock?.removeAllListeners("exit");
      mock?.kill("SIGTERM");
      await rm(root, { recursive: true, force: true });
    });

    test("after Quit, a message left in an inbox runs and reports, with no window", async () => {
      await openSettings();
      await toggle("Keep dawgs working after dawg-code quits").click();
      await toggle("Pause on battery").click();
      await expect(toggle("Pause on battery")).not.toBeChecked();
      await expect.poll(heldBy).toBe("app");
      // A terminal's host refuses meanwhile, naming dawg-code.
      const refused = await dawg(["dawgs", "host", "--endpoint", serverUrl]).ended;
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(/dawg-code runs the dawgs' work already \(process \d+ on /);

      await app.evaluate(({ app: electronApp }) => electronApp.quit());
      await expect.poll(windows).toBe(0);
      await send("Put the notes in order (kw-after).");
      await expect
        .poll(() => reportOf("kw-after"), { timeout: 60_000 })
        .toMatchObject({
          outcome: "finished",
          answer: "The notes are in order.",
        });
      await expect.poll(recorded).toContainEqual({
        title: "Rex finished: a message sent from elsewhere",
        body: "Its report is in Activity.",
        windows: 0,
      });
    });

    test("Quit completely stops the run where it is, keeps what waits, and leaves no process", async () => {
      await send("Count every word (kw-long).");
      const tray = () =>
        app.evaluate(() => (globalThis as unknown as WithStubs).__dawgAway.tray.busy);
      await expect.poll(tray, { timeout: 30_000 }).toBe(true);
      await send("Then tidy up (kw-later).");
      const menu = await app.evaluate(() =>
        (globalThis as unknown as WithStubs).__dawgAway.tray.click(),
      );
      expect(menu.slice(0, 2)).toEqual(["Working", "Rex"]);
      const asked = await quitCompletely();
      await expect(asked).toContainText(
        "Rex is working on a run. It stops where it is, and no message waiting in an inbox runs until you open dawg-code again: one message waits, for Rex.",
        { timeout: 30_000 },
      );

      await quitsWholly(asked);
      expect(await reportOf("kw-long")).toMatchObject({
        outcome: "stopped",
        why: "dawg-code closed while it worked, so it stopped.",
      });
      expect(await reportOf("kw-later")).toBeNull();
      expect(await inbox()).toHaveLength(1);
      expect(await stat(lockFile()).catch(() => null)).toBeNull();
      // The runs stopped first, and main heard so before it stopped the models.
      expect(await readFile(path.join(dataRoot, "logs", "main.log"), "utf8")).toContain(
        "The dawgs' runs have stopped: dawg-code is quitting.",
      );
    });

    test("a terminal's host does the work, and dawg-code says so until it takes it over", async () => {
      const terminal = dawg(["dawgs", "host", "--endpoint", serverUrl]);
      host = terminal.child;
      await expect
        .poll(terminal.stdout, { timeout: 60_000 })
        .toMatch(/Rex: finished, a message sent from elsewhere/);
      expect(await reportOf("kw-later")).toMatchObject({ answer: "Done from a terminal." });
      expect(terminal.stdout()).not.toMatch(/kw-later|Done from a terminal/);

      await launch(theme);
      await openSettings();
      const line = page.getByText(/^dawg dawgs host in a terminal runs your dawgs’ work now/);
      await expect(line).toContainText(`(process ${terminal.child.pid} on `);
      await line.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: path.join(shotDir, `host-elsewhere-${theme}.png`),
        animations: "disabled",
      });
      expect(await heldBy()).toBe("terminal");

      terminal.child.kill("SIGINT");
      expect((await terminal.ended).code).toBe(130);
      host = null;
      await expect(line).toBeHidden({ timeout: 20_000 });
      await expect.poll(heldBy).toBe("app");
    });

    test("a job fires while only the menu bar item is there", async () => {
      await app.evaluate(({ app: electronApp }) => electronApp.quit());
      await expect.poll(windows).toBe(0);
      const morning = dailyJob("0a0a0a0a", "Morning check", "Check the notes (kw-morning).", true);
      await setJobs([morning]);
      await expect
        .poll(() => reportOf("kw-morning"), { timeout: 60_000 })
        .toMatchObject({ outcome: "finished", answer: "Nothing new today." });
      await expect.poll(recorded).toContainEqual({
        title: "Rex finished: Morning check",
        body: "Its report is in Activity.",
        windows: 0,
      });
      // Claimed once, and planned for tomorrow.
      const [kept] = await jobsOnDisk();
      expect(kept).toMatchObject({ fireCount: 1 });
      expect(kept?.nextFireAt).toBeGreaterThan(Date.now());
    });

    test("Quit completely counts the jobs, and stops the run of one where it is", async () => {
      const [morning] = await jobsOnDisk();
      const endless = dailyJob("0b0b0b0b", "Big read", "Read everything (kw-endless).", true);
      await setJobs([morning as Job, endless]);
      const busy = () =>
        app.evaluate(() => (globalThis as unknown as WithStubs).__dawgAway.tray.busy);
      await expect.poll(busy, { timeout: 60_000 }).toBe(true);
      const asked = await quitCompletely();
      await expect(asked).toContainText(
        "Rex is working on a run. It stops where it is, and no job runs until you open dawg-code again: two are set, for Rex.",
        { timeout: 30_000 },
      );
      await page.screenshot({
        path: path.join(shotDir, `quit-jobs-completely-${theme}.png`),
        animations: "disabled",
      });
      await quitsWholly(asked);
      expect(await reportOf("kw-endless")).toMatchObject({
        outcome: "stopped",
        why: "dawg-code closed while it worked, so it stopped.",
      });
      // Its time was counted as it fired: it runs again tomorrow, not at the next launch.
      const stopped = (await jobsOnDisk()).find(({ id }) => id === endless.id);
      expect(stopped).toMatchObject({ fireCount: 1 });
      expect(stopped?.nextFireAt).toBeGreaterThan(Date.now());
      expect(await inbox()).toEqual([]);
    });

    test("opened at login with no window, it runs the job that was due while it was closed", async () => {
      const others = await jobsOnDisk();
      const login = dailyJob("0c0c0c0c", "Evening check", "Check the notes (kw-login).", true);
      await setJobs([...others, login]);
      await launch(theme, true);
      await expect
        .poll(() => reportOf("kw-login"), { timeout: 60_000 })
        .toMatchObject({ outcome: "finished", answer: "Done at login." });
      await expect.poll(recorded).toContainEqual({
        title: "Rex finished: Evening check",
        body: "Its report is in Activity.",
        windows: 0,
      });
      expect(await windows()).toBe(0);
      expect(await heldBy()).toBe("app");
      // The one stopped by quitting has not run again (`reportOf` finds one run of it).
      expect(await reportOf("kw-endless")).toMatchObject({ outcome: "stopped" });

      // With nothing at work, quitting completely asks for the jobs alone.
      const asked = await quitCompletely();
      await expect(asked).toContainText(
        "No job runs until you open dawg-code again: three are set, for Rex.",
        { timeout: 30_000 },
      );
      await asked.getByRole("button", { name: "Cancel" }).click();
      await openSettings();
      await toggle("Keep dawgs working after dawg-code quits").click();
      await expect(toggle("Keep dawgs working after dawg-code quits")).not.toBeChecked();
      await app.evaluate(({ app: electronApp }) => electronApp.quit());
      const plain = page.getByRole("alertdialog", { name: "Quit dawg-code?" });
      await expect(plain).toContainText("No job runs until you open dawg-code again:");
      await expect(
        plain.getByRole("button", { name: "Keep them working in the menu bar" }),
      ).toBeVisible();
      await page.screenshot({
        path: path.join(shotDir, `quit-jobs-${theme}.png`),
        animations: "disabled",
      });
      await quitsWholly(plain);
      expect(await jobsOnDisk()).toHaveLength(3);
    });
  });
}
