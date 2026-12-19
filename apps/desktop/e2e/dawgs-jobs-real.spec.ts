/**
 * Jobs (Phase 6, milestone 15) on the real engine, against the scripted mock model server
 * (`packages/mock-model`). Rex is made with `dawg dawgs` before the app starts. The person asks Rex
 * for something every Monday: Rex calls `CronCreate` with `durable: true`, the engine raises the
 * card, and nothing is kept until the person's yes. Approved under a name of their own, the job is
 * in Rex's `jobs.json` and its Jobs view; "Run now" makes a run of Rex's own, with no chat open,
 * whose report shows in Activity under the job's name. Then the same, read again in the other theme.
 *
 * The card and the Jobs view are shot dark and light into e2e/screenshots/dawgs (DAWG_SHOTS names
 * another folder), named `jobs-real-…`.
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

const ASK = "Every Monday morning, check Tally's dependencies and tell me what needs to change.";
const PROMPT =
  "Check Tally's dependencies for new versions. Say which ones matter before the next release, and why.";
const SAID = "It is in my Jobs. Its report comes to Activity.";
const ANSWER = "Two packages have new versions; one of them matters before the release.";

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    title: {
      match: { system: "short title" },
      replies: Array.from({ length: 20 }, () => ({ text: "Weekly checks" })),
    },
    rex: {
      match: { system: "(@rex). Your role" },
      replies: [
        {
          toolCalls: [
            {
              name: "CronCreate",
              arguments: {
                cron: "0 9 * * 1",
                prompt: PROMPT,
                durable: true,
                name: "Weekly dependency check",
              },
            },
          ],
        },
        { text: SAID },
        // The job's run, which is Rex's too.
        { text: ANSWER },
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

/** Rex's jobs as its folder keeps them. */
async function jobsOnDisk(): Promise<{ id: string; prompt: string; job: { name: string } }[]> {
  const folder = path.join(dataRoot, "dawgs");
  const id = (await readdir(folder)).find((name) => name.startsWith("d-"));
  if (id === undefined) throw new Error("No dawg");
  const raw = await readFile(path.join(folder, id, "jobs.json"), "utf8").catch(() => null);
  return raw === null ? [] : JSON.parse(raw).tasks;
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
const tab = (name: string) => main().getByRole("tab", { name });
const job = (name: string) => main().getByRole("article", { name });

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  root = await mkdtemp(path.join(tmpdir(), "dawg-jobs-real-"));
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
  await setAppearance("dark");
});

test.afterAll(async () => {
  // A job is set: quitting would ask first (milestone 16), and nobody answers here.
  await app?.evaluate(() =>
    (globalThis as unknown as { __dawgAway: { letQuit(): void } }).__dawgAway.letQuit(),
  );
  await app?.close();
  app = null;
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  problems.length = 0;
});

test("Rex asks to make a job, and only the person's yes on the card makes it", async () => {
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await row("Rex").click();
  const field = page.getByRole("textbox", { name: "Message to Rex" });
  await field.fill(ASK);
  await field.press("Enter");
  const card = main().getByRole("region", {
    name: "Permission needed: Rex wants to run this every Monday at 09:00",
  });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card.getByRole("textbox", { name: "Name" })).toHaveValue("Weekly dependency check");
  await expect(card.getByRole("region", { name: "The prompt each run is given" })).toContainText(
    PROMPT,
  );
  await expect(row("Rex")).toHaveAccessibleName(/a new job/);
  // Nothing is kept while the card waits.
  expect(await jobsOnDisk()).toEqual([]);
  await shoot("jobs-real-40-card", "dark");

  await card.getByRole("textbox", { name: "Name" }).fill("Dependencies on Monday");
  await card.getByRole("button", { name: /^Make the job/ }).click();
  await expect(
    main().getByText("You made the job Dependencies on Monday, every Monday at 09:00"),
  ).toBeVisible();
  await expect(main().getByText(SAID)).toBeVisible({ timeout: 30_000 });
  const kept = await jobsOnDisk();
  expect(kept).toHaveLength(1);
  expect(kept[0]).toMatchObject({ prompt: PROMPT, job: { name: "Dependencies on Monday" } });
  expect(problems).toEqual([]);
});

test("it is in Jobs, and Run now makes a run whose report shows in Activity", async () => {
  // The run waits for half a minute of quiet after the chat's turn: coding comes first.
  test.setTimeout(180_000);
  await main().getByRole("button", { name: "Open Jobs" }).click();
  await expect(tab("Jobs")).toHaveAttribute("aria-selected", "true");
  const made = job("Dependencies on Monday");
  await expect(made).toContainText("Every Monday at 09:00");
  await expect(made).toContainText(PROMPT);
  await expect(made).toContainText("Not run yet");
  await shoot("jobs-real-41-jobs", "light");

  await made.getByRole("button", { name: "Run now" }).click();
  const open = made.getByRole("button", { name: "Open the report" });
  await expect(open).toBeVisible({ timeout: 90_000 });
  await open.click();
  await expect(main().getByRole("region", { name: "Report: Finished" })).toBeVisible();
  await expect(main()).toContainText("From the job Dependencies on Monday, every Monday at 09:00");
  await expect(main().getByText(ANSWER).first()).toBeVisible();
  await shoot("jobs-real-42-report", "dark");
  expect(problems).toEqual([]);
});

test("the Jobs view and the report read the same in the other theme", async () => {
  await setAppearance("light");
  await expect(main()).toContainText("From the job Dependencies on Monday, every Monday at 09:00");
  await tab("Jobs").click();
  const made = job("Dependencies on Monday");
  await expect(made).toContainText(/Finished, Today, \d\d:\d\d/);
  await expect(made.getByRole("button", { name: "Run now" })).toBeEnabled();
  expect(problems).toEqual([]);
});
