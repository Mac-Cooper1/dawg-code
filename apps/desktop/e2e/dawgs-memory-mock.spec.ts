/**
 * A dawg's Memory view and the "Remembered" line (Phase 6, milestone 5) on the mock engine, with
 * the approved mockup's team, whose Rex has the mockup's notes: each screen in both themes, at the
 * mockup's size, to be put beside it. Undo and Remember it in a chat; a change undone and put back
 * from the Memory view; About you edited.
 *
 * Screenshots go to e2e/screenshots/dawgs (DAWG_SHOTS names another folder), named `memory-…`.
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

const PAST = "You want release notes in the past tense.";

let app: ElectronApplication | null = null;
let page: Page;
let dawgHome: string;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

async function setAppearance(theme: ResolvedTheme): Promise<void> {
  await page.evaluate(
    (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
}

/** The window in light, then dark: dark is how it is left. */
async function shoot(name: string): Promise<void> {
  for (const theme of ["light", "dark"] as const) {
    await setAppearance(theme);
    await page.screenshot({
      path: path.join(shotDir, `${name}-${theme}.png`),
      animations: "disabled",
    });
  }
}

const main = () => page.getByRole("main");
const notes = () => page.getByRole("navigation", { name: "Rex’s notes" });
const rail = () => page.getByRole("complementary", { name: "Recent changes" });
const book = (title: string) => page.getByRole("region", { name: title });
const log = () => main().getByRole("log", { name: "Transcript" });

test.beforeAll(async () => {
  await mkdir(shotDir, { recursive: true });
  dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-memory-mock-"));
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
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900);
  });
  await setAppearance("dark");
  await page
    .getByRole("button", { name: "Dismiss" })
    .first()
    .click({ timeout: 10_000 })
    .catch(() => {});
  await page.getByRole("button", { name: /^Dawgs/ }).click();
});

test.afterAll(async () => {
  await app?.close();
  app = null;
  if (dawgHome) await rm(dawgHome, { recursive: true, force: true });
});

test.beforeEach(() => {
  problems.length = 0;
});
test.afterEach(() => {
  expect(problems).toEqual([]);
});

test("Rex's Memory view: the index with its changes, a topic file and a day of the log", async () => {
  await page
    .getByRole("navigation", { name: "Dawgs" })
    .getByRole("button", { name: /^Rex, / })
    .click();
  await page.getByRole("tab", { name: "Memory" }).click();
  await expect(book("Always in mind").getByText(PAST)).toBeVisible();
  await expect(book("Always in mind").getByText("New today")).toBeVisible();
  await expect(rail().getByRole("listitem")).toHaveCount(2);
  await shoot("memory-10-index");
  await notes().getByRole("button", { name: "Release notes" }).click();
  await expect(
    book("Release notes").getByText("No version numbers inside the text."),
  ).toBeVisible();
  await shoot("memory-11-topic");
  await notes().getByRole("button", { name: "Today" }).click();
  await expect(page.getByText("Handed Biscuit the writing.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Edit/ })).toHaveCount(0);
  await shoot("memory-12-day");
});

test("a change undone from the rail, and put back", async () => {
  await notes().getByRole("button", { name: "Always in mind" }).click();
  await rail()
    .getByRole("button", { name: `Undo: ${PAST}` })
    .click();
  await expect(rail().getByRole("button", { name: `Put it back: ${PAST}` })).toBeVisible();
  await expect(book("Always in mind").getByText(PAST)).toHaveCount(0);
  await shoot("memory-13-undone");
  await rail()
    .getByRole("button", { name: `Put it back: ${PAST}` })
    .click();
  await expect(book("Always in mind").getByText(PAST)).toBeVisible();
});

test("About you, edited", async () => {
  await notes().getByRole("button", { name: "About you" }).click();
  await expect(page.getByText("Dates day first, prices in euros.")).toBeVisible();
  await expect(rail()).toHaveCount(0);
  await page.getByRole("button", { name: "Edit About you" }).click();
  await expect(page.getByRole("textbox", { name: "The text of About you" })).toBeFocused();
  await shoot("memory-14-about-edit");
  await page.getByRole("textbox", { name: "The text of About you" }).press("End");
  await page.keyboard.type("\n- I am in Lisbon this month.");
  await page.getByRole("button", { name: "Save the notes" }).click();
  await expect(page.getByText("I am in Lisbon this month.")).toBeVisible();
});

test("a chat that remembers, with Undo and Remember it", async () => {
  await page
    .getByRole("navigation", { name: "Dawgs" })
    .getByRole("button", { name: /^Moose, / })
    .click();
  await page.getByRole("tab", { name: /^Chat/ }).click();
  const field = page.getByRole("textbox", { name: "Message to Moose" });
  await field.fill("Remember that the build runs on Fridays, before noon");
  await field.press("Enter");
  await expect(log().getByText("Remembered")).toBeVisible();
  await expect(log().getByText("The build runs on Fridays, before noon.")).toBeVisible();
  await expect(log().getByText(/It is in my notes now/)).toBeVisible();
  await shoot("memory-20-remembered");
  await log()
    .getByRole("button", { name: "Undo: The build runs on Fridays, before noon." })
    .click();
  await expect(log().getByText("Forgotten")).toBeVisible();
  await shoot("memory-21-forgotten");
  await log()
    .getByRole("button", { name: "Remember it again: The build runs on Fridays, before noon." })
    .click();
  await expect(log().getByText("Remembered")).toBeVisible();
});
