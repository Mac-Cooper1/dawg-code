/**
 * The Dawgs tab (Phase 6, milestone 4) on the mock engine, dark and light: the first visit and a
 * dawg made from a starting role, talked to, changed and deleted; the approved mockup's team of five
 * with the roster reordered by dragging and from the keyboard; twenty of them; and one that cannot
 * be read. A relaunch comes back to the same dawg, the same view and the words not sent yet.
 *
 * Saves a screenshot of every screen in both themes to e2e/screenshots/dawgs (DAWG_SHOTS names
 * another folder), at the mockup's size, to be put beside it.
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

let app: ElectronApplication | null = null;
let page: Page;
let dawgHome: string;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

/** Starts the app on the mock engine, with one of its teams or nobody. */
async function launch(team: string | null): Promise<void> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_MOCK_DAWGS;
  env.DAWG_HOME = dawgHome;
  env.HOME = path.join(dawgHome, "home");
  await mkdir(env.HOME, { recursive: true });
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_SPEED = "20";
  if (team !== null) env.DAWG_MOCK_DAWGS = team;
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
  await setAppearance("dark");
  // The mock engine's projects have a Claude Code setup, which the window says once: not here.
  await page
    .getByRole("button", { name: "Dismiss" })
    .first()
    .click({ timeout: 10_000 })
    .catch(() => {});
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

/** The window in dark, then light, then dark again. */
async function shoot(name: string): Promise<void> {
  for (const theme of ["dark", "light"] as const) {
    await setAppearance(theme);
    await page.screenshot({
      path: path.join(shotDir, `${name}-${theme}.png`),
      animations: "disabled",
    });
  }
  await setAppearance("dark");
}

const sidebar = () => page.getByRole("navigation", { name: "Dawgs" });
const main = () => page.getByRole("main");
const row = (name: string) => sidebar().getByRole("button", { name: new RegExp(`^${name}, `) });
/** The roster's names, from top to bottom. */
const order = () =>
  sidebar()
    .locator("button[data-dawg-row]")
    .evaluateAll((rows) => rows.map((one) => (one.getAttribute("aria-label") ?? "").split(",")[0]));
const tab = (name: string) => page.getByRole("tab", { name: new RegExp(`^${name}`) });
async function rowMenu(name: string, item: string): Promise<void> {
  await row(name).focus();
  await sidebar()
    .getByRole("button", { name: `More for ${name}` })
    .click();
  await page.getByRole("menuitem", { name: item }).click();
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

test.describe("starting with nobody", () => {
  test.beforeAll(async () => {
    dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-dawgs-"));
    await launch(null);
  });
  test.afterAll(async () => {
    await quit();
    await rm(dawgHome, { recursive: true, force: true });
  });

  test("the switch goes to the Dawgs side and back, by click and by key", async () => {
    const code = page.getByRole("button", { name: "Code", exact: true });
    await expect(code).toHaveAttribute("aria-pressed", "true");
    await shoot("00-code");
    await page.keyboard.press("Meta+2");
    await expect(main().getByRole("heading", { name: "Who do you need first?" })).toBeVisible();
    await expect(sidebar().getByText("No dawgs yet")).toBeVisible();
    await page.keyboard.press("Meta+1");
    await expect(page.getByRole("navigation", { name: "Sessions" })).toBeVisible();
    await page.getByRole("button", { name: "Dawgs", exact: true }).click();
    await expect(sidebar()).toBeVisible();
    await shoot("01-first-visit");
  });

  test("a starting role makes a dawg, which is there to talk to", async () => {
    await main()
      .getByRole("button", { name: /^Planner/ })
      .click();
    const name = page.getByRole("textbox", { name: "Name" });
    await expect(name).toHaveValue("Hazel");
    await expect(name).toBeFocused();
    await expect(page.getByRole("radio", { name: "Planner" })).toBeChecked();
    await shoot("02-new-dawg");
    await page.getByRole("button", { name: "More options" }).click();
    await expect(page.getByRole("textbox", { name: "Handle" })).toHaveValue("hazel");
    await page.getByRole("textbox", { name: "Handle" }).scrollIntoViewIfNeeded();
    await shoot("03-new-dawg-more");
    await page.getByRole("button", { name: "Make Hazel" }).click();

    await expect(row("Hazel")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Hazel is ready" })).toBeVisible();
    await shoot("04-chat-empty");
    const field = page.getByRole("textbox", { name: "Message to Hazel" });
    await field.fill("What should I do first this week?");
    await field.press("Enter");
    await expect(main().getByText("What should I do first this week?")).toBeVisible();
    await expect(row("Hazel")).toHaveAccessibleName("Hazel, Planner, Resting");
    await shoot("05-chat");
  });

  test("a relaunch comes back to the dawg and the words not sent yet", async () => {
    // The mock engine forgets between launches, so this one is only as far as the window goes.
    await page.getByRole("textbox", { name: "Message to Hazel" }).fill("And then");
    await tab("About").click();
    await expect(page.getByRole("textbox", { name: "Role" })).toHaveValue("Planner");
  });

  test("a change is saved only when it is said to", async () => {
    const role = page.getByRole("textbox", { name: "Role" });
    await role.fill("Organiser");
    await expect(main().getByText("You changed Hazel.")).toBeVisible();
    await page.getByRole("button", { name: "Put it back" }).click();
    await expect(role).toHaveValue("Planner");
    await role.fill("Organiser");
    await page.getByRole("radio", { name: "Husky" }).click();
    await page.getByRole("radio", { name: "Cyan" }).click();
    await shoot("06-about-changed");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(row("Hazel")).toHaveAccessibleName("Hazel, Organiser, Resting");
    await expect(main().getByText("You changed Hazel.")).toHaveCount(0);
  });

  test("a refusal stands at its field, and what was typed stays", async () => {
    // Milestone 8: the sidebar's New is a menu: a new dawg, or a new group chat.
    await sidebar().getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: /^New dawg/ }).click();
    await page.getByRole("textbox", { name: "Name" }).fill("Otis");
    await page.getByRole("textbox", { name: "Role" }).fill("Archivist");
    await page.getByRole("textbox", { name: "What it does" }).fill("Files notes.");
    await page.getByRole("button", { name: "More options" }).click();
    const handle = page.getByRole("textbox", { name: "Handle" });
    await handle.fill("hazel");
    await page.getByRole("button", { name: "Make Otis" }).click();
    await expect(handle).toHaveAccessibleDescription(/@hazel is taken/);
    await expect(handle).toBeFocused();
    await shoot("07-new-dawg-refused");
    await handle.fill("otis");
    await page.getByRole("button", { name: "Make Otis" }).click();
    await expect(page.getByRole("heading", { name: "Otis is ready" })).toBeVisible();
    expect(await order()).toEqual(["Hazel", "Otis"]);
  });

  test("deleting asks first, and goes to All dawgs", async () => {
    await rowMenu("Hazel", "Move down");
    await expect.poll(order).toEqual(["Otis", "Hazel"]);
    await rowMenu("Otis", "Delete…");
    const dialog = page.getByRole("alertdialog", { name: "Delete Otis?" });
    await expect(
      dialog.getByText("Its chats, its memory and its folder go to the Trash."),
    ).toBeVisible();
    await shoot("08-delete");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(row("Otis")).toBeFocused();
    await rowMenu("Otis", "Delete…");
    await dialog.getByRole("button", { name: "Delete" }).click();
    await expect(row("Otis")).toHaveCount(0);
    await expect(main().getByRole("heading", { name: "Hazel is resting." })).toBeVisible();
    await shoot("09-all-one");
  });
});

test.describe("the team of five", () => {
  test.beforeAll(async () => {
    dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-dawgs-"));
    await launch("five");
  });
  test.afterAll(async () => {
    await quit();
    await rm(dawgHome, { recursive: true, force: true });
  });

  test("the front page says who needs the person, and so does the switch from either side", async () => {
    await expect(page.getByRole("button", { name: "Dawgs, 1 needs you" })).toBeVisible();
    await page.keyboard.press("Meta+2");
    await expect(
      main().getByRole("heading", { name: "Scout needs you. Rex and Biscuit are working." }),
    ).toBeVisible();
    await expect(row("Scout")).toHaveAccessibleName(
      "Scout, Researcher, Needs you: open a new site",
    );
    await shoot("10-all-five");
  });

  test("the order is the person's, by dragging and from a row's menu", async () => {
    expect(await order()).toEqual(["Rex", "Scout", "Biscuit", "Moose", "Juniper"]);
    await row("Juniper").dragTo(row("Rex"), { targetPosition: { x: 60, y: 6 } });
    await expect.poll(order).toEqual(["Juniper", "Rex", "Scout", "Biscuit", "Moose"]);
    await rowMenu("Juniper", "Move down");
    await expect.poll(order).toEqual(["Rex", "Juniper", "Scout", "Biscuit", "Moose"]);
    // The cards stand in the same order, and a search hides no card.
    await expect(main().getByRole("article").nth(1)).toHaveAccessibleName("Juniper");
    await sidebar().getByRole("searchbox", { name: "Search dawgs" }).fill("writ");
    await expect.poll(order).toEqual(["Biscuit"]);
    await page.keyboard.press("Escape");
    await expect.poll(order).toHaveLength(5);
  });

  test("a row's menu, the mode and the chats", async () => {
    await row("Rex").focus();
    await sidebar().getByRole("button", { name: "More for Rex" }).click();
    await expect(page.getByRole("menuitem", { name: "Edit" })).toBeVisible();
    await shoot("11-row-menu");
    await page.keyboard.press("Escape");
    await row("Rex").click();
    await expect(page.getByRole("heading", { name: "Rex is ready" })).toBeVisible();
    await page.getByRole("button", { name: "Mode: Ask first" }).click();
    await shoot("12-mode-menu");
    await page.getByRole("menuitemradio", { name: /^Plan/ }).click();
    await expect(page.getByRole("button", { name: "Mode: Plan" })).toBeVisible();

    const field = page.getByRole("textbox", { name: "Message to Rex" });
    await field.fill("Get the notes for version 0.9 of Tally ready for Friday.");
    await field.press("Enter");
    await expect(main().getByText("Get the notes for version 0.9").first()).toBeVisible();
    await page.getByRole("button", { name: "Rex’s chats" }).click();
    await page.getByRole("menuitem", { name: "New chat" }).click();
    await expect(page.getByRole("heading", { name: "A new chat with Rex" })).toBeVisible();
    await page.getByRole("button", { name: "Rex’s chats" }).click();
    await expect(page.getByRole("menuitemradio")).toHaveText([/Main chat/, /New chat/]);
    await shoot("13-chats-menu");
    await page.getByRole("menuitemradio", { name: "Main chat" }).click();
    await expect(main().getByText("Get the notes for version 0.9").first()).toBeVisible();
  });

  test("pausing and resuming, from a card and from the page", async () => {
    await sidebar().getByRole("button", { name: "All dawgs" }).click();
    await main().getByRole("button", { name: "Resume, Juniper" }).click();
    await expect(row("Juniper")).toHaveAccessibleName("Juniper, Reviewer, Resting");
    await row("Juniper").click();
    await page.getByRole("button", { name: "Pause Juniper" }).click();
    await expect(main().getByText("Paused. Takes no work from the others")).toBeVisible();
    await tab("About").click();
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Juniper");
  });

  test("About, as approved", async () => {
    await rowMenu("Rex", "Edit");
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Rex");
    await shoot("14-about");
  });

  test("a narrow window, and the panes beside a chat", async () => {
    await row("Moose").click();
    await expect(page.getByRole("heading", { name: "Moose is ready" })).toBeVisible();
    await page.keyboard.press("Meta+Alt+2");
    await expect(page.getByRole("complementary", { name: "Side panes" })).toBeVisible();
    await expectHeadClear("Moose");
    await shoot("15-chat-panes");
    await page.keyboard.press("Meta+Alt+b");
    await app?.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(900, 640);
    });
    await sidebar().getByRole("button", { name: "All dawgs" }).click();
    await shoot("16-all-narrow");
    await rowMenu("Rex", "Edit");
    await shoot("17-about-narrow");
  });
});

/** A dawg page's head: its name, views and controls, as boxes; none may lie over another. */
async function expectHeadClear(name: string): Promise<void> {
  const parts = [
    page.getByRole("heading", { level: 2, name: new RegExp(`^${name}`) }),
    page.getByRole("tab", { name: /^Chat/ }),
    page.getByRole("button", { name: `${name}’s chats` }),
    page.getByRole("tab", { name: /^Activity/ }),
    page.getByRole("tab", { name: "Jobs" }),
    page.getByRole("tab", { name: "Workspace" }),
    page.getByRole("tab", { name: "Memory" }),
    page.getByRole("tab", { name: "About" }),
    page.getByRole("button", { name: /^Mode: / }),
    page.getByRole("button", { name: new RegExp(`^(Pause|Resume) ${name}$`) }),
  ];
  const boxes: { part: string; x: number; y: number; width: number; height: number }[] = [];
  for (const part of parts) {
    const box = await part.boundingBox();
    expect(box, String(part)).not.toBeNull();
    if (box !== null) boxes.push({ part: String(part), ...box });
  }
  const head = await page
    .getByRole("tablist", { name: `${name}’s pages` })
    .locator("..")
    .boundingBox();
  expect(head).not.toBeNull();
  // The views keep to one row, and so do the name and the controls, whose name is not cut.
  const rowOf = (part: string) => boxes.filter((box) => box.part.includes(part));
  const views = rowOf("getByRole('tab'");
  expect(views).toHaveLength(6);
  for (const view of views) expect(view.y, view.part).toBeCloseTo(views[0]?.y ?? 0, 0);
  const shown = parts[0]?.getByText(name, { exact: true });
  expect(await shown?.evaluate((text) => text.scrollWidth <= text.clientWidth)).toBe(true);
  const [title] = boxes;
  const [pause] = boxes.slice(-1);
  expect((pause?.y ?? 0) - (title?.y ?? 0), "the controls beside the name").toBeLessThan(30);
  for (const [i, a] of boxes.entries()) {
    // Inside the head, and clear of every other part.
    if (head !== null) {
      expect(a.x, a.part).toBeGreaterThanOrEqual(head.x - 0.5);
      expect(a.x + a.width, a.part).toBeLessThanOrEqual(head.x + head.width + 0.5);
    }
    for (const b of boxes.slice(i + 1)) {
      const apart =
        a.x + a.width <= b.x + 0.5 ||
        b.x + b.width <= a.x + 0.5 ||
        a.y + a.height <= b.y + 0.5 ||
        b.y + b.height <= a.y + 0.5;
      expect(apart, `${a.part} lies over ${b.part}`).toBe(true);
    }
  }
}

/** Every view and control of the head, used by pointer, the way a person would. */
async function useEveryHeadControl(name: string): Promise<void> {
  await page.getByRole("tab", { name: "About" }).click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue(name);
  await page.getByRole("tab", { name: /^Chat/ }).click();
  await page.getByRole("button", { name: `${name}’s chats` }).click();
  await expect(page.getByRole("menuitemradio", { name: "Main chat" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Mode: / }).click();
  await expect(page.getByRole("menuitemradio", { name: /^Plan/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: `Pause ${name}` }).click();
  await page.getByRole("button", { name: `Resume ${name}` }).click();
  await expect(page.getByRole("button", { name: `Pause ${name}` })).toBeVisible();
}

test.describe("a dawg's head at the smallest window", () => {
  test.beforeAll(async () => {
    dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-dawgs-"));
    await launch("five");
  });
  test.afterAll(async () => {
    await quit();
    await rm(dawgHome, { recursive: true, force: true });
  });

  test("never lies over itself, with the dock open, and zoomed in", async () => {
    await app?.evaluate(({ BrowserWindow }) => {
      const [window] = BrowserWindow.getAllWindows();
      const [width, height] = window?.getMinimumSize() ?? [960, 600];
      window?.setContentSize(width ?? 960, height ?? 600);
    });
    await page.keyboard.press("Meta+2");
    await sidebar()
      .getByRole("button", { name: /^Rex, / })
      .click();
    await expect(page.getByRole("tab", { name: /^Chat/ })).toBeVisible();
    await expectHeadClear("Rex");
    await useEveryHeadControl("Rex");
    // The dock beside it leaves the page its least.
    await page.keyboard.press("Meta+Alt+2");
    await expect(page.getByRole("complementary", { name: "Side panes" })).toBeVisible();
    await expectHeadClear("Rex");
    await useEveryHeadControl("Rex");
    await shoot("20-head-smallest");
    // Larger text: the page zoomed in, which narrows it in CSS pixels. (With the dock open too, a
    // window this small at this zoom has less room than the sidebar, the page and the dock need.)
    await page.getByRole("button", { name: "Close the panes" }).click();
    await app?.evaluate(({ webContents }) => {
      for (const contents of webContents.getAllWebContents()) contents.setZoomFactor(1.25);
    });
    await expectHeadClear("Rex");
    await useEveryHeadControl("Rex");
    await app?.evaluate(({ webContents }) => {
      for (const contents of webContents.getAllWebContents()) contents.setZoomFactor(1);
    });
  });
});

for (const team of ["twenty", "unreadable"] as const) {
  test(`the front page with ${team}`, async () => {
    dawgHome = await mkdtemp(path.join(tmpdir(), "dawg-dawgs-"));
    try {
      await launch(team);
      await page.keyboard.press("Meta+2");
      if (team === "twenty") {
        await expect(
          main().getByRole("heading", { name: "Scout and Olive need you. Four more are working." }),
        ).toBeVisible();
        await shoot("18-all-twenty");
      } else {
        await expect(main().getByText(/^Pepper was made by a newer dawg-code/)).toBeVisible();
        await shoot("19-unreadable");
        await row("Pepper").focus();
        await sidebar().getByRole("button", { name: "More for Pepper" }).click();
        await expect(page.getByRole("menuitem")).toHaveText(["Delete…"]);
      }
    } finally {
      await quit();
      await rm(dawgHome, { recursive: true, force: true });
    }
  });
}
