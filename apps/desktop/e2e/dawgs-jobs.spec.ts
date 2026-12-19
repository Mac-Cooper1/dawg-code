/**
 * Phase 6, milestone 15: jobs, on the mock engine's team "alone" (the approved design's afternoon),
 * dark and light. A dawg's Jobs view as the design draws it; a dawg asks to make a job in a chat,
 * the person approves it on the card with a name of their own, and it appears in Jobs; "Run now"
 * makes a run whose report shows in Activity, under the job's name.
 *
 * Saves a screenshot of the Jobs view and of the job card in both themes to
 * e2e/screenshots/dawgs-jobs (DAWG_SHOTS names another folder).
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { PreloadApi, ResolvedTheme } from "../src/shared/bridge.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const shotDir =
  process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs-jobs");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

let app: ElectronApplication | null = null;
let page: Page;
let dawgHome: string;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

/** Starts the app on the mock engine with the team that works alone, in a theme. */
async function launch(theme: ResolvedTheme): Promise<void> {
  dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-jobs-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  env.DAWG_HOME = dawgHome;
  env.HOME = path.join(dawgHome, "home");
  await mkdir(env.HOME, { recursive: true });
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_SPEED = "20";
  env.DAWG_MOCK_DAWGS = "alone";
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  page = await app.firstWindow();
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900);
  });
  await page.evaluate(
    (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
  await page
    .getByRole("button", { name: "Dismiss" })
    .first()
    .click({ timeout: 10_000 })
    .catch(() => {});
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await expect(page.getByRole("navigation", { name: "Dawgs" })).toBeVisible();
}

async function quit(): Promise<void> {
  // Jobs are set and Rex works: quitting would ask first (milestone 16), and nobody answers here.
  await app?.evaluate(() =>
    (globalThis as unknown as { __dawgAway: { letQuit(): void } }).__dawgAway.letQuit(),
  );
  await app?.close();
  app = null;
  await rm(dawgHome, { recursive: true, force: true });
}

async function shot(name: string, theme: ResolvedTheme): Promise<void> {
  await page.screenshot({
    path: path.join(shotDir, `${name}-${theme}.png`),
    animations: "disabled",
  });
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
const jobsTab = () => main().getByRole("tab", { name: "Jobs" });
const job = (name: string) => main().getByRole("article", { name });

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
  test.describe(`jobs (${theme})`, () => {
    test.beforeAll(async () => {
      await launch(theme);
    });
    test.afterAll(async () => {
      await quit();
    });

    test("a dawg's Jobs view shows each job as the approved design draws it", async () => {
      await row("Rex").click();
      await jobsTab().click();
      await expect(main().getByRole("heading", { name: "Rex’s jobs" })).toBeVisible();
      const weekly = job("Weekly dependency check");
      await expect(weekly).toContainText("Every Monday at 09:00");
      await expect(weekly.getByRole("button", { name: "Run now" })).toBeEnabled();
      await expect(job("Morning summary")).toContainText("It was due 3 times");
      await expect(job("Release notes, first draft")).toContainText("Not while it is paused");
      await shot("jobs", theme);
      // The schedule's editor, folded into the card.
      await weekly.getByRole("button", { name: "Change the schedule" }).click();
      await expect(weekly.getByRole("group", { name: "Day" })).toBeVisible();
      await shot("jobs-schedule", theme);
      await weekly.getByRole("button", { name: "Cancel" }).click();
    });

    test("a dawg asks to make a job in a chat, and the person approves it on the card", async () => {
      await row("Moose").click();
      await main().getByRole("tab", { name: "Chat" }).click();
      const field = page.getByRole("textbox", { name: "Message to Moose" });
      await field.fill(
        "Every Monday morning, check the dependencies and tell me what needs to change before the next release.",
      );
      await field.press("Enter");
      const card = main().getByRole("region", {
        name: "Permission needed: Moose wants to run this every Monday at 09:00",
      });
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card.getByRole("textbox", { name: "Name" })).toHaveValue(
        "Weekly dependency check",
      );
      await expect(
        card.getByRole("region", { name: "The prompt each run is given" }),
      ).toContainText("Check Tally’s dependencies for new versions.");
      await shot("jobask", theme);
      await card.getByRole("textbox", { name: "Name" }).fill("Dependencies on Monday");
      await card.getByRole("button", { name: /^Make the job/ }).click();
      await expect(
        main().getByText("You made the job Dependencies on Monday, every Monday at 09:00"),
      ).toBeVisible();
      await main().getByRole("button", { name: "Open Jobs" }).click();
      await expect(jobsTab()).toHaveAttribute("aria-selected", "true");
      const made = job("Dependencies on Monday");
      await expect(made).toContainText("Every Monday at 09:00");
      await expect(made).toContainText("Not run yet");
      await expect(made).toContainText(/You approved it today/);
    });

    test("Run now makes a run whose report shows in Activity", async () => {
      const made = job("Dependencies on Monday");
      await made.getByRole("button", { name: "Run now" }).click();
      const open = made.getByRole("button", { name: "Open the report" });
      await expect(open).toBeVisible({ timeout: 30_000 });
      await expect(made).toContainText(/Finished, Today, \d\d:\d\d/);
      await open.click();
      const report = main().getByRole("region", { name: "Report: Finished" });
      await expect(report).toBeVisible();
      await expect(main()).toContainText(
        "From the job Dependencies on Monday, every Monday at 09:00",
      );
      await expect(
        main().getByRole("article", { name: "This is a job’s prompt, not typed in a chat" }),
      ).toContainText("Check Tally’s dependencies for new versions.");
      const runs = main().getByRole("navigation", { name: "Moose’s runs" });
      await expect(runs.getByRole("button", { name: /^Dependencies on Monday/ })).toContainText(
        "Job",
      );
    });
  });
}
