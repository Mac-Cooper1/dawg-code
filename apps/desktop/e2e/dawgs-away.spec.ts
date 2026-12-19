/**
 * Phase 6, milestone 16: dawgs at work while the person is away, on the mock engine's team "alone"
 * (Rex at work on a run, Scout's run waiting on the person), dark and light:
 *
 * - Settings → Dawgs, "Working while you are away": the four switches do what they say, and are
 *   the same after a restart;
 * - quitting while a run works asks first, and each of the three answers does what it says: Cancel
 *   stays, "Keep them working in the menu bar" turns the setting on and goes there, Quit quits and
 *   leaves no process of the app's;
 * - from the menu bar item: a dawg opens at its run, "Open dawg-code" brings the window back, and
 *   "Quit completely" asks and quits;
 * - the offer made at the first job.
 *
 * The menu bar item, the login item, the sleep blocker and the power are main's stand-ins, as in
 * every test (src/main/away/system.ts), read and driven through `globalThis.__dawgAway`. The menu is
 * macOS's own, so it has no picture here: its lines are written to `menubar.txt` beside the
 * screenshots (e2e/screenshots/dawgs-away; DAWG_SHOTS names another folder).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { AwayStubs } from "../src/main/away/system.ts";
import type { PreloadApi, ResolvedTheme } from "../src/shared/bridge.ts";
import { leftOver, processesOf } from "./processes.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const shotDir =
  process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs-away");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };
type WithStubs = { __dawgAway: AwayStubs };

let app: ElectronApplication;
let page: Page;
let dawgHome: string;
/** Whether the app under test is open: one that quit can be asked nothing. */
let running = false;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

function watch(next: Page): void {
  next.on("pageerror", (error) => problems.push(String(error)));
  next.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
}

async function launch(theme: ResolvedTheme): Promise<void> {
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
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 60_000 });
  running = true;
  page = await app.firstWindow();
  watch(page);
  // Nothing of a test's reaches Notification Center.
  await app.evaluate(({ BrowserWindow, Notification }) => {
    Notification.prototype.show = () => {};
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
    .click({ timeout: 5_000 })
    .catch(() => {});
}

/** What main's stand-ins recorded, without their functions. */
const stubs = () =>
  app.evaluate(() => {
    const { tray, loginItem, sleepBlocker } = (globalThis as unknown as WithStubs).__dawgAway;
    return {
      tray: { shown: tray.shown, busy: tray.busy },
      loginItem: loginItem.sets,
      awake: sleepBlocker.held,
    };
  });
/** The person clicks the menu bar item: the menu's lines. */
const clickTray = () =>
  app.evaluate(() => (globalThis as unknown as WithStubs).__dawgAway.tray.click());
const choose = (label: string) =>
  app.evaluate(
    (_electronModule, chosen) =>
      (globalThis as unknown as WithStubs).__dawgAway.tray.choose(chosen),
    label,
  );
/** ⌘Q, the app menu's Quit and the Dock's all arrive as this. */
const pressQuit = () => app.evaluate(({ app: electronApp }) => electronApp.quit());
const windows = () =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length).catch(() => -1);
const dockShows = () => app.evaluate(({ app: electronApp }) => electronApp.dock?.isVisible());

const question = (name = "Quit dawg-code?") => page.getByRole("alertdialog", { name });
const toggle = (name: string) => page.getByRole("switch", { name });

async function shot(name: string, theme: ResolvedTheme): Promise<void> {
  await page.screenshot({
    path: path.join(shotDir, `${name}-${theme}.png`),
    animations: "disabled",
  });
}

async function openSettings(): Promise<void> {
  await page.getByRole("button", { name: /^Dawgs(,|$)/ }).click();
  await page.getByRole("button", { name: "All dawgs" }).click();
  await page.getByRole("main").getByRole("button", { name: "Dawgs settings" }).click();
  await expect(page.getByRole("heading", { name: "Working while you are away" })).toBeVisible();
}

/** Answers Quit, and waits until the app and every process it started are gone. */
async function quitsWholly(act: () => Promise<unknown>): Promise<void> {
  const pid = app.process().pid as number;
  const before = processesOf(pid, dawgHome);
  expect(before.length).toBeGreaterThan(1);
  const closed = app.waitForEvent("close");
  await act().catch(() => {});
  await closed;
  running = false;
  await expect.poll(() => leftOver(before, dawgHome), { timeout: 20_000 }).toEqual([]);
}

/**
 * The window's store, through React's own mark on the root: there are no jobs to approve yet, so
 * nothing on the page makes the offer (milestone 15 will).
 */
async function offerFor(name: string): Promise<boolean> {
  return page.evaluate((wanted) => {
    const root = document.getElementById("root") as unknown as Record<string, unknown>;
    const key = Object.keys(root).find((one) => one.startsWith("__reactContainer$"));
    interface Fiber {
      child: Fiber | null;
      memoizedProps: { store?: { getState(): unknown } } | null;
    }
    let fiber = key === undefined ? null : (root[key] as Fiber | null);
    while (fiber !== null && fiber.memoizedProps?.store === undefined) fiber = fiber.child;
    const state = fiber?.memoizedProps?.store?.getState() as {
      dawgs: { dawgs: Record<string, { id: string; name: string }> };
      actions: { offerBackgroundWork(dawgId: string): boolean };
    };
    const dawg = Object.values(state.dawgs.dawgs).find((one) => one.name === wanted);
    return dawg !== undefined && state.actions.offerBackgroundWork(dawg.id);
  }, name);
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
  test.describe(`dawgs at work while the person is away (${theme})`, () => {
    test.beforeAll(async () => {
      dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-away-"));
      await launch(theme);
    });
    test.afterAll(async () => {
      if (running) {
        await app
          .evaluate(() => (globalThis as unknown as WithStubs).__dawgAway.letQuit())
          .catch(() => {});
        await app.close().catch(() => {});
      }
      await rm(dawgHome, { recursive: true, force: true });
    });

    test("Background work's switches do what they say, and are the same after a restart", async () => {
      await openSettings();
      await expect(toggle("Keep dawgs working after dawg-code quits")).not.toBeChecked();
      await expect(toggle("Open dawg-code when you log in")).not.toBeChecked();
      await expect(toggle("Keep the Mac awake while a run works")).not.toBeChecked();
      await expect(toggle("Pause on battery")).toBeChecked();
      // Rex works: the menu bar item shows, and nothing keeps the Mac awake.
      await expect.poll(stubs).toEqual({
        tray: { shown: true, busy: true },
        loginItem: [],
        awake: false,
      });
      await toggle("Pause on battery").scrollIntoViewIfNeeded();
      await shot("background", theme);

      // On battery, Settings says why nothing starts; off, it no longer does.
      await app.evaluate(() => (globalThis as unknown as WithStubs).__dawgAway.power.set(true));
      const onBattery = page.getByText(
        "On battery: nothing starts by itself until the Mac is plugged in.",
      );
      await expect(onBattery).toBeVisible();
      await toggle("Pause on battery").click();
      await expect(onBattery).toBeHidden();

      await toggle("Open dawg-code when you log in").click();
      await toggle("Keep the Mac awake while a run works").click();
      await expect.poll(stubs).toEqual({
        tray: { shown: true, busy: true },
        loginItem: [true],
        awake: true,
      });
      const saved = async () =>
        JSON.parse(await readFile(path.join(dawgHome, "settings.json"), "utf8")).desktop;
      await expect.poll(saved).toMatchObject({
        keepDawgsWorking: false,
        openAtLogin: true,
        keepAwakeForRuns: true,
        pauseOnBattery: false,
      });

      await app.evaluate(() => (globalThis as unknown as WithStubs).__dawgAway.letQuit());
      await app.close();
      await launch(theme);
      await openSettings();
      await expect(toggle("Keep dawgs working after dawg-code quits")).not.toBeChecked();
      await expect(toggle("Open dawg-code when you log in")).toBeChecked();
      await expect(toggle("Keep the Mac awake while a run works")).toBeChecked();
      await expect(toggle("Pause on battery")).not.toBeChecked();
      // It holds the Mac awake for Rex again; the login item is not set a second time.
      await expect.poll(stubs).toMatchObject({ loginItem: [], awake: true });
      await toggle("Open dawg-code when you log in").click();
      await expect.poll(stubs).toMatchObject({ loginItem: [false] });
      await page.getByRole("button", { name: /Back to Dawgs/ }).click();
    });

    test("the offer at the first job has both switches, and is made once", async () => {
      const row = page
        .getByRole("navigation", { name: "Dawgs" })
        .getByRole("button", { name: /^Moose, / });
      await row.click();
      await page.getByRole("main").getByRole("tab", { name: "Chat" }).click();
      expect(await offerFor("Moose")).toBe(true);
      const offer = page.getByRole("region", { name: "Your first job" });
      await expect(offer).toContainText("both off now:");
      await expect(
        offer.getByRole("switch", { name: "Keep dawgs working after dawg-code quits" }),
      ).not.toBeChecked();
      await shot("offer", theme);
      await offer.getByRole("button", { name: "Done" }).click();
      await expect(offer).toBeHidden();
      expect(await offerFor("Moose")).toBe(false);
    });

    test("quitting while Rex works asks first, and Cancel stays", async () => {
      await pressQuit();
      await expect(question()).toBeVisible();
      await expect(question()).toContainText(
        "Rex is working on a run. If you quit, it stops where it is, and no message waiting in an inbox runs until you open dawg-code again:",
      );
      await shot("quit", theme);
      await question().getByRole("button", { name: "Cancel" }).click();
      await expect(question()).toBeHidden();
      expect(await windows()).toBe(1);
      // Escape is Cancel, and quitting asks again.
      await pressQuit();
      await expect(question()).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(question()).toBeHidden();
      expect(await windows()).toBe(1);
    });

    test("Keep them working goes to the menu bar, whose menu opens a dawg and dawg-code", async () => {
      await pressQuit();
      await question().getByRole("button", { name: "Keep them working in the menu bar" }).click();
      await expect.poll(windows).toBe(0);
      await expect.poll(dockShows).toBe(false);
      expect(await stubs()).toMatchObject({ tray: { shown: true, busy: true }, awake: true });

      const menu = await clickTray();
      expect(menu).toEqual([
        "Working",
        "Rex",
        "Needs you",
        "Scout",
        "-",
        "Pause all dawgs",
        "Open dawg-code",
        "-",
        "Quit completely",
      ]);
      await writeFile(path.join(shotDir, "menubar.txt"), `${menu.join("\n")}\n`);

      // Scout, at its run that waits; the window and the Dock icon are back.
      const opened = app.waitForEvent("window");
      expect(await choose("Scout")).toBe(true);
      page = await opened;
      watch(page);
      await expect(page.getByRole("main").getByRole("button", { name: /Allow once/ })).toBeVisible({
        timeout: 30_000,
      });
      await expect.poll(dockShows).toBe(true);

      // With the setting on, Quit goes back to the menu bar without asking.
      await pressQuit();
      await expect.poll(windows).toBe(0);
      const again = app.waitForEvent("window");
      await clickTray();
      await choose("Open dawg-code");
      page = await again;
      watch(page);
      await openSettings();
      await expect(toggle("Keep dawgs working after dawg-code quits")).toBeChecked();
    });

    test("Quit completely asks, without the third answer, and leaves no process", async () => {
      await clickTray();
      await choose("Quit completely");
      const asked = question("Quit dawg-code completely?");
      await expect(asked).toContainText("Rex is working on a run. It stops where it is");
      await expect(asked.getByRole("button")).toHaveText(["Quit", "Cancel"]);
      await shot("quit-completely", theme);
      await quitsWholly(() => asked.getByRole("button", { name: "Quit" }).click());
    });

    test("the Mac shutting down is not held up, though Rex works", async () => {
      await launch(theme);
      await openSettings();
      await toggle("Keep dawgs working after dawg-code quits").click();
      await expect(toggle("Keep dawgs working after dawg-code quits")).not.toBeChecked();
      await quitsWholly(async () => {
        await app.evaluate(({ app: electronApp }) => {
          (globalThis as unknown as WithStubs).__dawgAway.shutDown();
          let held = 0;
          electronApp.on("before-quit", (event) => {
            if (event.defaultPrevented) held += 1;
            console.log(`held: ${held}`);
          });
        });
        // Another app asks "Save changes?", and the person clicks here before answering it.
        await page.getByRole("heading", { name: "Working while you are away" }).click();
        // What macOS asks of each app then. Held once, the shutdown would be called off.
        await pressQuit();
      });
      // Asked once, and let through: nothing was waited for, the page's answer least of all.
      const log = await readFile(path.join(dawgHome, "logs", "main.log"), "utf8");
      expect(log.match(/held: \d+/g)).toEqual(["held: 0"]);
    });

    test("with the setting off again, the question's Quit quits", async () => {
      await launch(theme);
      await openSettings();
      await expect(toggle("Keep dawgs working after dawg-code quits")).not.toBeChecked();
      // After a shutdown that was called off: dawg-code is brought to the front minutes later.
      await app.evaluate(({ app: electronApp }) => {
        (globalThis as unknown as WithStubs).__dawgAway.shutDown();
        const now = Date.now;
        Date.now = () => now() + 6 * 60_000;
        electronApp.emit("did-become-active");
        Date.now = now;
      });
      await pressQuit();
      await expect(question()).toBeVisible();
      await quitsWholly(() => question().getByRole("button", { name: "Quit" }).click());
    });
  });
}
