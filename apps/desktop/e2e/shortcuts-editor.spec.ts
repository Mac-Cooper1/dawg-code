/**
 * Settings → Shortcuts' editor (round 8), end to end on the mock engine with a temporary HOME
 * and DAWG_HOME. From the keyboard, in dark and then light: an action's shortcut is changed by
 * recording keys in the dialog (a chord in dark, one key in light), saved into
 * ~/.dawg/keybindings.json, and the menu bar, the command palette and the window's own keys
 * follow; then it is reset to its default, and they follow again. Nothing is written under
 * ~/.claude.
 */
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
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

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

let app: ElectronApplication;
let page: Page;
let root: string;
let home: string;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-shortcuts-editor-"));
  home = path.join(root, "home");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  env.HOME = home;
  env.DAWG_HOME = path.join(root, "data");
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_SPEED = "Infinity";
  env.DAWG_CREDENTIAL_STORE = "memory";
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
});

test.afterAll(async () => {
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
  if (pageErrors.length > 0) console.log(`Errors in the page:\n${pageErrors.join("\n")}`);
});

const main = () => page.getByRole("main");
const sidebar = () => page.getByRole("navigation", { name: "Sessions" });
const dawgFile = () => path.join(home, ".dawg", "keybindings.json");
const TITLE = "Show or hide the sidebar";

async function setAppearance(theme: ResolvedTheme): Promise<void> {
  await page.evaluate(
    (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
}

/** The menu bar's item for an action: its label and the key it shows. */
function menuItem(id: string) {
  return app.evaluate(({ Menu }, id) => {
    const found = Menu.getApplicationMenu()?.getMenuItemById(id);
    return found ? { label: found.label, accelerator: found.accelerator ?? null } : null;
  }, id);
}

async function openShortcuts(): Promise<void> {
  await page.keyboard.press("Meta+Comma");
  const nav = page.getByRole("navigation", { name: "Settings pages" });
  await nav.getByRole("button", { name: "Shortcuts", exact: true }).click();
  await expect(main().getByRole("heading", { level: 1 })).toHaveText("Shortcuts");
}

async function backToSessions(): Promise<void> {
  await page.getByRole("button", { name: "Back to sessions", exact: true }).click();
  await expect(sidebar()).toBeVisible();
}

/** Opens the row's menu from the keyboard and chooses an item. */
async function chooseFromRow(item: string): Promise<void> {
  const button = main().getByRole("button", { name: `Edit the shortcut for ${TITLE}` });
  await button.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const choice = menu.getByRole("menuitem", { name: item });
  const focused = () => page.evaluate(() => document.activeElement?.textContent ?? "");
  // The menu takes focus a frame after it opens, and each key moves it a frame later: a key
  // pressed, or focus read, before that is lost on a busy machine.
  await expect(menu.locator('[role="menuitem"]:focus')).toHaveCount(1);
  for (let step = 0; step < 6; step += 1) {
    if (await choice.evaluate((element) => element === document.activeElement)) break;
    const before = await focused();
    await page.keyboard.press("ArrowDown");
    await expect.poll(focused).not.toBe(before);
  }
  await expect(choice).toBeFocused();
  await page.keyboard.press("Enter");
}

/** The palette's row for the action, opened from the sessions view and closed again. */
async function paletteRow(): Promise<{ name: string; keys: string }> {
  await page.keyboard.press("Meta+KeyK");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await page.keyboard.type("sidebar");
  const option = palette.getByRole("option", { name: new RegExp(`^${TITLE}`) });
  await expect(option).toBeVisible();
  const found = {
    name: (await option.getAttribute("aria-label")) ?? "",
    keys: (await option.locator("kbd").allTextContents()).join(" "),
  };
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  return found;
}

/** Presses keys with focus out of any text field, and expects the sidebar to toggle. */
async function toggleSidebarWith(keys: readonly string[]): Promise<void> {
  const before = await sidebar().count();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const key of keys) await page.keyboard.press(key);
  await expect(sidebar()).toHaveCount(before === 0 ? 1 : 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const key of keys) await page.keyboard.press(key);
  await expect(sidebar()).toHaveCount(before);
}

const CASES: {
  theme: ResolvedTheme;
  press: string[];
  recorded: string;
  file: string;
  menu: { label: RegExp; accelerator: string | null };
  palette: { name: string; keys: string };
  conflicts: boolean;
}[] = [
  {
    theme: "dark",
    press: ["Control+KeyK", "Control+KeyB"],
    recorded: "Recorded Control K then Control B.",
    file: "ctrl+k ctrl+b",
    // A chord cannot be an accelerator: it shows after the label, and the window runs it.
    menu: { label: /sidebar \[⌃K ⌃B\]$/, accelerator: null },
    palette: { name: `${TITLE}, Control K then Control B`, keys: "⌃K ⌃B" },
    // ⌃K and ⌃B edit text in macOS text fields: said before saving.
    conflicts: true,
  },
  {
    theme: "light",
    press: ["Alt+Meta+KeyJ"],
    recorded: "Recorded Option Command J.",
    file: "alt+cmd+j",
    menu: { label: /sidebar$/, accelerator: "Alt+CmdOrCtrl+J" },
    palette: { name: `${TITLE}, Option Command J`, keys: "⌥⌘J" },
    conflicts: false,
  },
];

test("the window is ready", async () => {
  await expect(sidebar()).toBeVisible({ timeout: 30_000 });
  const item = await menuItem("sidebar.toggle");
  expect(item?.accelerator).toBe("CmdOrCtrl+B");
});

for (const testCase of CASES) {
  test(`(${testCase.theme}) a shortcut recorded in Settings reaches the file, the menu and the palette, then resets`, async () => {
    await setAppearance(testCase.theme);
    await openShortcuts();

    // Change it: the dialog records from the moment it opens.
    await chooseFromRow("Change shortcut…");
    const dialog = page.getByRole("dialog", { name: `Change the shortcut for ${TITLE}` });
    await expect(dialog).toBeVisible();
    const recorder = dialog.getByRole("button", { name: /^New shortcut/ });
    await expect(recorder).toBeFocused();
    await expect(recorder).toHaveAccessibleName("New shortcut: recording, press the keys");
    for (const key of testCase.press) await page.keyboard.press(key);
    // One key waits the documented 3 seconds for a chord's second.
    await expect(dialog.getByRole("status")).toHaveText(testCase.recorded, { timeout: 10_000 });
    if (testCase.conflicts) {
      await expect(dialog.getByRole("heading", { name: "Before you save" })).toBeVisible();
    }
    const save = dialog.getByRole("button", { name: testCase.conflicts ? "Save anyway" : "Save" });
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(save).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(
      main().getByRole("button", { name: `Edit the shortcut for ${TITLE}` }),
    ).toBeFocused();

    // dawg's file has it, and the key it replaced unbound.
    const saved = JSON.parse(await readFile(dawgFile(), "utf8"));
    expect(saved.bindings).toEqual([
      { context: "Global", bindings: { [testCase.file]: "dawg:sidebar.toggle", "cmd+b": null } },
    ]);
    await expect
      .poll(async () => (await menuItem("sidebar.toggle"))?.accelerator ?? null)
      .toBe(testCase.menu.accelerator);
    expect((await menuItem("sidebar.toggle"))?.label).toMatch(testCase.menu.label);

    await backToSessions();
    expect(await paletteRow()).toEqual(testCase.palette);
    await toggleSidebarWith(testCase.press);

    // Reset: dawg's file says nothing about it again, and everything follows.
    await openShortcuts();
    await chooseFromRow("Reset to default");
    await expect(main().getByText(`${TITLE} has its default shortcuts again.`)).toBeAttached();
    const reset = JSON.parse(await readFile(dawgFile(), "utf8"));
    expect(reset.bindings).toEqual([{ context: "Global", bindings: {} }]);
    await expect
      .poll(async () => (await menuItem("sidebar.toggle"))?.accelerator ?? null)
      .toBe("CmdOrCtrl+B");
    expect((await menuItem("sidebar.toggle"))?.label).not.toContain("[");
    await backToSessions();
    expect(await paletteRow()).toEqual({ name: `${TITLE}, Command B`, keys: "⌘B" });
    await toggleSidebarWith(["Meta+KeyB"]);

    // Claude Code's folder is never made, let alone written.
    await expect(stat(path.join(home, ".claude"))).rejects.toThrow();
    expect(pageErrors).toEqual([]);
  });
}
