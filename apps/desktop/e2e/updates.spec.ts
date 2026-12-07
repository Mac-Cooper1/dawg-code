/**
 * Auto-update, end to end on the unpacked app and the mock engine. A development copy never
 * checks for updates: Settings → General → Updates says why (updates need a signed build), the
 * channel can still be chosen and is saved, Help → "Check for updates…" brings the section into
 * view with focus, and main never hands Squirrel a feed. Nothing reaches the network. HOME and
 * DAWG_HOME are temporary folders: the person's own files are never read.
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import type { PreloadApi } from "../src/shared/bridge.ts";

const appDir = path.resolve(import.meta.dirname, "..");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

let app: ElectronApplication;
let page: Page;
let root: string;
let dataRoot: string;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-updates-e2e-"));
  const home = path.join(root, "home");
  dataRoot = path.join(root, "data");
  await mkdir(home, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  env.HOME = home;
  env.DAWG_HOME = dataRoot;
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_SPEED = "Infinity";
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  page = await app.firstWindow();
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.evaluate(() =>
    (window as PreloadWindow).dawgPreload?.settings.update({ appearance: "dark" }),
  );
  // The window sends its menus once it has drawn.
  await expect.poll(() => menuLabel("help.check-for-updates")).toBe("Check for updates…");
});

test.afterAll(async () => {
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

function menuLabel(id: string): Promise<string | null> {
  return app.evaluate(
    ({ Menu }, id) => Menu.getApplicationMenu()?.getMenuItemById(id)?.label ?? null,
    id,
  );
}

async function choose(id: string): Promise<void> {
  await app.evaluate(({ Menu }, id) => {
    const found = Menu.getApplicationMenu()?.getMenuItemById(id);
    if (!found) throw new Error(`No menu item ${id}`);
    found.click();
  }, id);
}

/**
 * An arrow key held as a person holds it: Radix moves focus a moment after the key goes down and
 * checks the radio it lands on only while the key is still down, which a press too quick for a
 * person misses.
 */
async function arrow(key: "ArrowDown" | "ArrowUp", to: Locator): Promise<void> {
  await page.keyboard.down(key);
  await expect(to).toBeFocused();
  await page.keyboard.up(key);
}

function updateState() {
  return page.evaluate(() => (window as PreloadWindow).dawgPreload?.updates.state());
}

/** Squirrel's feed: empty unless main set one, which a development copy never does. */
function squirrelFeed(): Promise<string> {
  return app.evaluate(({ autoUpdater }) => autoUpdater.getFeedURL());
}

test("a development copy never checks, and main says why", async () => {
  await expect.poll(async () => (await updateState())?.unsupported).toBe("development");
  expect(await updateState()).toMatchObject({ channel: "stable", status: "idle" });
  expect(await squirrelFeed()).toBe("");
});

test("Help → Check for updates… opens Settings → General's Updates with focus", async () => {
  await choose("help.check-for-updates");
  const heading = page.getByRole("heading", { level: 2, name: "Updates" });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(page.getByRole("heading", { level: 1, name: "General" })).toBeVisible();
  const section = page.getByRole("region", { name: "Updates" });
  await expect(section.getByRole("status")).toHaveText(
    /^Version \S+\. Updates are off in this copy\.$/,
  );
  await expect(section.getByText(/^Updates need a signed build\./)).toBeVisible();
  await expect(section.getByRole("button", { name: "Check now" })).toHaveCount(0);
  // Asking changed nothing: still no feed, still idle.
  expect(await squirrelFeed()).toBe("");
  expect((await updateState())?.status).toBe("idle");
  // Nothing to restart into, so the title bar offers nothing.
  await expect(page.getByRole("button", { name: /Restart to update/ })).toHaveCount(0);
});

test("the channel is chosen with the keyboard and saved", async () => {
  const section = page.getByRole("region", { name: "Updates" });
  const channel = section.getByRole("radiogroup", { name: "Update channel" });
  const stable = channel.getByRole("radio", { name: "Stable" });
  const beta = channel.getByRole("radio", { name: "Beta" });
  await expect(stable).toBeChecked();
  await stable.focus();
  await arrow("ArrowDown", beta);
  await expect(beta).toBeChecked();
  await expect.poll(async () => (await updateState())?.channel).toBe("beta");
  await expect
    .poll(async () => {
      const text = await readFile(path.join(dataRoot, "settings.json"), "utf8").catch(() => "{}");
      return (JSON.parse(text) as { desktop?: { updateChannel?: string } }).desktop?.updateChannel;
    })
    .toBe("beta");
  // A new channel in a copy that never checks still sets no feed.
  expect(await squirrelFeed()).toBe("");
  // Back to stable for whatever runs next.
  await arrow("ArrowUp", stable);
  await expect(stable).toBeChecked();
});

test("no page errors", () => {
  expect(pageErrors).toEqual([]);
});
