/**
 * Phase 6, milestone 13: reports in the app, on the mock engine's team "alone" (the approved
 * design's afternoon), dark and light. A run appears in a dawg's Activity, its ask is answered
 * there, and a report is marked unread until it is opened; "Pause all" stops a run at work. With no
 * window, a run's end is a notification main raises: it names the dawg, carries no model text, and
 * a click opens the dawg at that run.
 *
 * Notifications never reach the screen: main's `Notification.prototype.show` is swapped for a
 * recorder, and main is told no window has focus.
 *
 * Saves a screenshot of each state of the approved design in both themes to
 * e2e/screenshots/dawgs-alone (DAWG_SHOTS names another folder).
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
  process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs-alone");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

let app: ElectronApplication | null = null;
let page: Page;
let dawgHome: string;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

function watch(next: Page): void {
  next.on("pageerror", (error) => problems.push(String(error)));
  next.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
}

/** Starts the app on the mock engine with the team that works alone, in a theme. */
async function launch(theme: ResolvedTheme): Promise<void> {
  dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-alone-"));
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
  watch(page);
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
  // The switch counts who needs the person: "Dawgs, 1 needs you".
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await expect(page.getByRole("navigation", { name: "Dawgs" })).toBeVisible();
}

async function quit(): Promise<void> {
  // Milestone 16: quitting while Rex works asks first; a test's teardown goes unasked.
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
const activityTab = () => main().getByRole("tab", { name: /^Activity/ });
const runs = (name: string) => main().getByRole("navigation", { name: `${name}’s runs` });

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
  test.describe(`dawgs at work alone (${theme})`, () => {
    test.beforeAll(async () => {
      await launch(theme);
    });
    test.afterAll(async () => {
      await quit();
    });

    test("All dawgs says who needs the person, who works, and who has a report", async () => {
      await page.getByRole("button", { name: "All dawgs" }).click();
      await expect(main().getByRole("heading", { level: 2 }).first()).toHaveText(
        "Scout needs you. Rex is working.",
      );
      await expect(main().getByText("has a report to read")).toBeVisible();
      await expect(row("Moose")).toHaveAccessibleName(/Stopped at a limit/);
      await shot("alone", theme);
    });

    test("a report is unread until it is opened", async () => {
      await row("Rex").click();
      // One report waits: counted on the tab before Activity shows.
      await expect(activityTab()).toHaveAccessibleName("Activity, 1 report to read");
      await activityTab().click();
      const list = runs("Rex");
      await expect(list.getByText("Working").first()).toBeVisible();
      const unread = list.getByRole("button", { name: /Write three lines on what moved/ });
      await expect(unread).toContainText("Not read yet");
      await unread.click();
      const card = main().getByRole("region", { name: "Report: Needs you" });
      await expect(card).toBeVisible();
      await expect(unread).not.toContainText("Not read yet");
      await expect(activityTab()).toHaveAccessibleName("Activity");
      // Its figures against its limits, and what the card offers to do.
      await expect(main().getByText(/of work, of its 30 · 58K tokens, of 2M/)).toBeVisible();
      const grant = card.getByRole("button", { name: "Let Rex hand work to Moose from now on" });
      await expect(grant).toBeVisible();
      await expect(
        card.getByRole("button", { name: "Undo: The notes for 0.9 are checked." }),
      ).toBeVisible();
      await expect(main().getByRole("button", { name: "Continue in chat" })).toBeVisible();
      await shot("activity", theme);
      await grant.click();
      await expect(card.getByText("Rex may hand work to Moose now.")).toBeVisible();
    });

    test("a run waits on the person, who answers it in Activity, and its report is there", async () => {
      await row("Scout").click();
      await expect(
        main().getByText("A run of Scout’s waits for you: open a new site."),
      ).toBeVisible();
      await main().getByRole("button", { name: "Open the run" }).click();
      const allow = main().getByRole("button", { name: /Allow once/ });
      await expect(allow).toBeVisible();
      await expect(
        main().getByRole("article", { name: "This was sent from elsewhere, not typed in a chat" }),
      ).toBeVisible();
      await shot("waiting", theme);
      await allow.click();
      const card = main().getByRole("region", { name: "Report: Finished" });
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText("Remembered");
      await expect(row("Scout")).toHaveAccessibleName(/^Scout, Researcher, Resting/);
    });

    test("a dawg is muted from its row's menu, and shows the crossed bell", async () => {
      await row("Moose").focus();
      await sidebar().getByRole("button", { name: "More for Moose" }).click();
      await page.getByRole("menuitem", { name: "Mute notifications" }).click();
      await expect(row("Moose")).toHaveAccessibleName(/Notifications muted$/);
      await row("Juniper").focus();
      await sidebar().getByRole("button", { name: "More for Juniper" }).click();
      await expect(page.getByRole("menuitem", { name: "Mute notifications" })).toBeVisible();
      await shot("notify", theme);
      await page.keyboard.press("Escape");
    });

    test("About keeps a dawg's own limits", async () => {
      await row("Biscuit").click();
      await main().getByRole("tab", { name: "About" }).click();
      const minutes = main().getByRole("textbox", { name: "Minutes of work a day" });
      await minutes.fill("60");
      await minutes.press("Enter");
      await expect(minutes).toHaveAccessibleDescription("Its own. The default is 240.");
      await minutes.scrollIntoViewIfNeeded();
      await shot("budgets", theme);
    });

    test("Settings → Dawgs has Pause all and the default limits", async () => {
      await page.getByRole("button", { name: "All dawgs" }).click();
      await main().getByRole("button", { name: "Dawgs settings" }).click();
      await expect(page.getByRole("switch", { name: "Pause all dawgs" })).not.toBeChecked();
      await expect(page.getByRole("textbox", { name: "Runs a day" })).toHaveValue("48");
      await shot("settings", theme);
      await page.getByRole("button", { name: /Back to Dawgs/ }).click();
    });

    test("Pause all stops the run at work and starts nothing, until Resume all", async () => {
      await page.getByRole("button", { name: "All dawgs" }).click();
      await main().getByRole("button", { name: "Pause all" }).click();
      await expect(main().getByRole("heading", { name: "All dawgs are paused" })).toBeVisible();
      await expect(row("Rex")).toHaveAccessibleName(/^Rex, Lead, Paused/);
      await expect(sidebar().getByText("All dawgs are paused")).toBeVisible();
      await shot("pausedall", theme);
      await row("Rex").click();
      await activityTab().click();
      await runs("Rex")
        .getByRole("button", { name: /Put the bugs in BUGS.md in order/ })
        .click();
      await expect(main().getByRole("region", { name: "Report: Stopped" })).toContainText(
        "You paused all dawgs, so it stopped where it was.",
      );
      await page.getByRole("button", { name: "All dawgs" }).click();
      await main().getByRole("button", { name: "Resume all" }).click();
      await expect(main().getByRole("button", { name: "Pause all" })).toBeVisible();
    });
  });
}

/** What main recorded in place of each notification, and how many windows were open then. */
interface Recorded {
  title: string;
  body: string;
  windows: number;
}

test.describe("with no window", () => {
  test.beforeAll(async () => {
    await launch("dark");
  });
  test.afterAll(async () => {
    await quit();
  });

  test("a run's end is a notification that names the dawg, carries no model text, and opens it", async () => {
    // Nothing is focused, as far as main can tell, and notifications are recorded.
    await app?.evaluate(({ BrowserWindow, Notification }) => {
      const saved = globalThis as unknown as Record<string, unknown>;
      BrowserWindow.getFocusedWindow = () => null;
      const shown: unknown[] = [];
      const recorded: Recorded[] = [];
      saved.e2eShown = shown;
      saved.e2eRecorded = recorded;
      Notification.prototype.show = function (this: Notification) {
        shown.push(this);
        recorded.push({
          title: this.title,
          body: this.body,
          windows: BrowserWindow.getAllWindows().length,
        });
      };
    });
    await row("Scout").click();
    await activityTab().click();
    const allow = main().getByRole("button", { name: /Allow once/ });
    await expect(allow).toBeVisible();
    // Answered, then every window closed: the run goes on, and ends with nobody watching.
    await allow.click();
    await app?.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.close();
    });
    const recorded = () =>
      app?.evaluate(() => (globalThis as unknown as { e2eRecorded: Recorded[] }).e2eRecorded ?? []);
    await expect
      .poll(async () => (await recorded())?.map(({ title }) => title) ?? [], { timeout: 30_000 })
      .toContain("Scout finished: a message sent from elsewhere");
    const notice = (await recorded())?.find(({ title }) => title.startsWith("Scout finished"));
    expect(notice).toEqual({
      title: "Scout finished: a message sent from elsewhere",
      body: "Its report is in Activity.",
      windows: 0,
    });
    // Neither the prompt nor the answer, in any notification.
    for (const one of (await recorded()) ?? []) {
      expect(`${one.title} ${one.body}`).not.toMatch(/03\/04|CSV|guess|sheets-help/);
    }

    // A click opens dawg-code at that run.
    const opened = app?.waitForEvent("window");
    await app?.evaluate(() => {
      const list = (
        globalThis as unknown as { e2eShown: { title: string; emit(e: "click"): void }[] }
      ).e2eShown;
      list.find(({ title }) => title.startsWith("Scout finished"))?.emit("click");
    });
    page = (await opened) as Page;
    watch(page);
    await expect(page.getByRole("region", { name: "Report: Finished" })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByRole("main").getByRole("tab", { name: /^Activity/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });
});
