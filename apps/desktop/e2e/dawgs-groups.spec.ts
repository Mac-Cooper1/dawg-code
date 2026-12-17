/**
 * Group chats in the Dawgs tab (Phase 6, milestone 8) on the mock engine, dark and light: a group
 * chat of three is made from "New group chat"; the lead answers a message that names nobody, brings
 * in a teammate by name, and closes; with one round before a pause, the rounds stop at the limit,
 * `@` offers the members, and Continue (from the keyboard) goes on. "Show work" opens a member's
 * session. Who speaks is the mock engine's, by the protocol's own rules.
 *
 * Saves the roster, "New group chat", the group chat and a paused one in the theme of each run to
 * e2e/screenshots/dawgs (DAWG_SHOTS names another folder), named `group-…`.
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
const shotDir = process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

const ASK = "What could trip people up when they move to 0.9?";
const HEADLINE = "What should the headline be?";

let app: ElectronApplication | null = null;
let page: Page;
let dawgHome: string;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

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
  env.DAWG_MOCK_DAWGS = "five";
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  page = await app.firstWindow();
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  // The mockup's window.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900);
  });
  await page.evaluate(
    (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
  // The mock engine's projects have a Claude Code setup, which the window says once: not here.
  await page
    .getByRole("button", { name: "Dismiss" })
    .first()
    .click({ timeout: 10_000 })
    .catch(() => {});
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const log = () => main().getByRole("log", { name: "Transcript" });
const said = (name: string) => log().getByRole("article", { name: `${name} said` });
const field = () => page.getByRole("textbox", { name: "Message to Release 0.9" });

for (const theme of ["dark", "light"] as const) {
  test.describe(`group chats (${theme})`, () => {
    const shoot = (name: string) =>
      page.screenshot({
        path: path.join(shotDir, `${name}-${theme}.png`),
        animations: "disabled",
      });

    test.beforeAll(async () => {
      await mkdir(shotDir, { recursive: true });
      dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-groups-"));
      await launch(theme);
    });
    test.afterAll(async () => {
      await app?.close();
      app = null;
      await rm(dawgHome, { recursive: true, force: true });
    });
    test.beforeEach(() => {
      problems.length = 0;
    });
    test.afterEach(() => {
      expect(problems).toEqual([]);
    });

    test("a group chat of three is made from New group chat", async () => {
      await page.keyboard.press("Meta+2");
      await sidebar().getByRole("button", { name: "New", exact: true }).click();
      await page.getByRole("menuitem", { name: /^New group chat/ }).click();
      const form = page.getByRole("form", { name: "New group chat" });
      await expect(form).toBeVisible();
      await form.getByRole("textbox", { name: "Name" }).fill("Release 0.9");
      const who = form.getByRole("group", { name: "Who is in it" });
      for (const name of ["Rex", "Scout", "Biscuit"]) {
        await who.getByRole("button", { name: new RegExp(`^${name}`) }).click();
      }
      await expect(form.getByRole("radio", { name: /^Rex answers/ })).toBeChecked();
      await shoot("group-10-new");
      await form.getByRole("button", { name: "Start Release 0.9" }).click();
      await expect(main().getByRole("heading", { name: "Release 0.9 is ready" })).toBeVisible();
      await expect(
        sidebar().getByRole("button", { name: "Release 0.9, group chat, Rex, Scout, Biscuit" }),
      ).toBeVisible();
    });

    test("the lead answers, brings in a teammate by name, and closes", async () => {
      await field().fill(ASK);
      await field().press("Enter");
      await expect(said("Rex")).toHaveCount(2, { timeout: 20_000 });
      await expect(said("Rex").first()).toContainText("@scout, could you look at this?");
      await expect(said("Rex").first().getByText("Lead", { exact: true })).toBeVisible();
      await expect(said("Scout")).toHaveCount(1);
      await expect(said("Scout")).toContainText("Scout here:");
      await expect(said("Rex").last()).toContainText("Bringing it together");
      await expect(main().getByText("Rex answers when you name nobody")).toBeVisible();
      await shoot("group-11-chat");

      // Scout's work opens in place of the group chat, and Esc comes back.
      await said("Scout").getByRole("button", { name: "Show Scout’s work" }).click();
      await expect(
        main().getByRole("heading", { name: "Scout’s work in Release 0.9" }),
      ).toBeVisible();
      await expect(
        main().getByRole("region", { name: "What was said in Release 0.9" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(said("Scout")).toHaveCount(1);
    });

    test("a paused chat goes on after Continue", async () => {
      // One round before it pauses, from the head's menu.
      await main()
        .getByRole("button", { name: "Release 0.9: 3 dawgs, who leads, and when it pauses" })
        .click();
      const menu = page.getByRole("dialog", { name: "In this group" });
      await menu.getByRole("button", { name: "Fewer rounds" }).click();
      await expect(menu.getByRole("status", { name: "Rounds" })).toHaveText("2");
      await menu.getByRole("button", { name: "Fewer rounds" }).click();
      await expect(menu.getByRole("status", { name: "Rounds" })).toHaveText("1");
      await page.keyboard.press("Escape");

      await field().fill(HEADLINE);
      await field().press("Enter");
      const pause = log().getByRole("group", { name: "Paused after 1 round" });
      await expect(pause).toBeVisible({ timeout: 20_000 });
      await expect(said("Rex")).toHaveCount(3);
      await expect(said("Scout")).toHaveCount(1);
      await expect(
        sidebar().getByRole("button", { name: "Release 0.9, group chat, Paused after 1 round" }),
      ).toBeVisible();
      // `@` offers the members and everyone, as the approved design shows it paused.
      await field().fill("@");
      const people = page.getByRole("listbox", { name: "Who should answer" });
      await expect(people.getByRole("option")).toHaveCount(4);
      await shoot("group-12-paused");
      await page.keyboard.press("Escape");
      await field().fill("");

      // Continue, from the keyboard: Scout speaks in the next round.
      await pause.getByRole("button", { name: "Continue" }).focus();
      await page.keyboard.press("Enter");
      await expect(log().getByText("You chose Continue")).toBeVisible();
      await expect(said("Scout")).toHaveCount(2, { timeout: 20_000 });
    });

    test("the roster shows the group chat above the dawgs", async () => {
      await sidebar().getByRole("button", { name: "All dawgs" }).click();
      await expect(sidebar().getByRole("heading", { name: "Group chats" })).toBeVisible();
      await shoot("group-14-roster");
      await sidebar()
        .getByRole("button", { name: /^Release 0\.9, group chat/ })
        .click();
      await expect(said("Scout")).toHaveCount(2);
    });
  });
}
