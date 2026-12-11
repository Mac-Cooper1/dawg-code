/**
 * Scheduled prompts, loops and monitors (Phase 5, round 6), end to end on the mock engine
 * (src/mock-engine/schedules.ts), played at once.
 *
 * - `/loop 5m check the deploy` runs the prompt, lists the loop in the Tasks pane with its next
 *   run and a line saying it runs only while dawg is open, and the loop's next run shows in the
 *   transcript as a scheduled prompt, not as the person's message. Cancel, once confirmed, takes
 *   it off the list.
 * - A prompt to watch the build starts a monitor: the Tasks pane marks it with its deadline, and
 *   the lines it printed show in the transcript under the monitor's name.
 * - Round 8: a durable task (CronCreate with `durable: true`) is marked in the Tasks pane as kept
 *   for the folder, with the line saying it runs only while dawg is open, in both themes, and is
 *   cancelled from the keyboard. The session's sidebar line says when the next run is.
 * - Round 8: Esc in the empty composer cancels a self-paced loop's waiting run with the notice
 *   `dawg` prints, and the Tasks pane and the sidebar line let it go.
 *
 * HOME and DAWG_HOME are temporary folders; the mock engine reads no files and runs nothing.
 */
import { mkdtemp, rm } from "node:fs/promises";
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
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-schedules-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  env.HOME = path.join(root, "home");
  env.DAWG_HOME = path.join(root, "data");
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_SPEED = "Infinity";
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  page = await app.firstWindow();
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
});

test.afterAll(async () => {
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const sidebar = () => page.getByRole("navigation", { name: "Sessions" });
const transcript = () => page.getByRole("log", { name: "Transcript" });
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const paneButtons = () => page.getByRole("navigation", { name: "Side panes" });
const dock = () => page.getByRole("complementary", { name: "Side panes" });

async function showTasks(): Promise<void> {
  if (!(await dock().isVisible())) {
    await paneButtons()
      .getByRole("button", { name: /^Tasks/ })
      .click();
  } else {
    await dock()
      .getByRole("tab", { name: /^Tasks/ })
      .click();
  }
  await expect(dock().getByRole("tab", { name: /^Tasks/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

test("/loop: listed in Tasks, runs as a scheduled prompt, and Cancel takes it off", async () => {
  await sidebar().getByRole("button", { name: "New session in tally" }).click();
  // The newest session opens at startup, so a message box shows before this one is made: type
  // only once the new session's own heading is up.
  await expect(page.getByRole("heading", { level: 1, name: "New session" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(composer()).toBeVisible();
  await composer().fill("/loop 5m check the deploy");
  await composer().press("Enter");

  // The loop's next run, drawn as scheduled: not the person's message.
  const run = transcript().getByRole("article", { name: "Loop, every 5 minutes" });
  await expect(run).toBeVisible({ timeout: 15_000 });
  await expect(run).toContainText("check the deploy");
  await expect(transcript().getByText(/A scheduled run of loop/)).toBeVisible();

  await showTasks();
  const list = dock().getByRole("list", { name: "Scheduled prompts and loops" });
  const row = list.getByRole("listitem", { name: "Loop: check the deploy" });
  await expect(row).toBeVisible();
  await expect(row).toContainText(/every 5 minutes · next run \d\d:\d\d · ran once/);
  await expect(dock().getByText(/run only while dawg is open/)).toBeVisible();
  // Round 8: the session's line in the sidebar says when the loop runs next.
  await expect(sidebar().getByText(/^Loop · next run \d\d:\d\d · ran once$/)).toBeVisible();

  await row.getByRole("button", { name: /^Cancel loop / }).click();
  const confirm = page.getByRole("alertdialog", { name: "Cancel “check the deploy”?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel the loop" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(dock().getByRole("heading", { name: "Scheduled prompts and loops" })).toHaveCount(0);
});

test("a monitor: marked in Tasks with its deadline, its lines in the transcript", async () => {
  await composer().fill("Watch the build log and fix what breaks");
  await composer().press("Enter");

  const lines = transcript().getByRole("region", { name: "Monitor · build log · 2 new lines" });
  await expect(lines).toBeVisible({ timeout: 15_000 });
  await expect(lines).toContainText("error TS2322");
  await expect(
    transcript().getByText(/a string is passed where a number is expected/),
  ).toBeVisible();

  await showTasks();
  const monitor = dock().getByRole("listitem", { name: /^tail -F build\.log/ });
  await expect(monitor).toContainText(/Monitor · stops at \d\d:\d\d · build log/);
  await monitor.getByRole("button", { name: /^Stop / }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Stop the command" }).click();
  await expect(monitor.getByRole("button", { name: /^Stop / })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

/** Presses Tab until `target` has focus, at most `limit` times. */
async function tabTo(target: Locator, limit = 120): Promise<void> {
  for (let i = 0; i < limit; i++) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

const DURABLE_ROW =
  "Durable recurring prompt: Summarise yesterday's commits on main in five lines.";

test("a durable task: kept for the folder, listed in Tasks and the sidebar line", async () => {
  await composer().fill("Every weekday morning, summarise the commits, kept across restarts");
  await composer().press("Enter");
  await expect(
    transcript()
      .getByText(/It is kept across restarts/)
      .first(),
  ).toBeVisible({
    timeout: 15_000,
  });

  await showTasks();
  const row = dock().getByRole("listitem", { name: DURABLE_ROW });
  await expect(row).toBeVisible();
  await expect(row).toContainText(/at 09:03 on weekdays · next run \d\d:\d\d/);
  // Review (round 8): it runs only in the mode it was made in, or a stricter one.
  await expect(row).toContainText("runs in Ask first mode or stricter");
  const list = dock().getByRole("list", { name: "Scheduled prompts and loops" });
  await expect(list).toHaveAccessibleDescription(/kept for this folder across restarts/);
  await expect(list).toHaveAccessibleDescription(
    /in the permission mode each was made in or a stricter one/,
  );
  await expect(list).toHaveAccessibleDescription(
    /only while dawg is open with a session of this folder/,
  );
  await expect(sidebar().getByText(/^Durable recurring prompt · next run /)).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  test(`the durable row reads in ${theme}`, async () => {
    await page.evaluate(
      (appearance) => (window as PreloadWindow).dawgPreload?.settings.update({ appearance }),
      theme,
    );
    await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
    const row = dock().getByRole("listitem", { name: DURABLE_ROW });
    await expect(row).toBeVisible();
    // The kind keeps a colour of its own against the page in both themes.
    const kind = row.getByText("Durable recurring prompt", { exact: true });
    await expect(kind).toBeVisible();
    const colours = await kind.evaluate((element) => ({
      kind: getComputedStyle(element).color,
      background: getComputedStyle(document.body).backgroundColor,
    }));
    expect(colours.kind).not.toBe("");
    expect(colours.kind).not.toBe(colours.background);
  });
}

test("a durable task is cancelled from the keyboard, in every session of the folder", async () => {
  const row = dock().getByRole("listitem", { name: DURABLE_ROW });
  const cancel = row.getByRole("button", { name: /^Cancel durable recurring prompt / });
  await tabTo(cancel);
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("any other session of this folder");
  await tabTo(confirm.getByRole("button", { name: "Cancel the scheduled prompt" }), 6);
  await page.keyboard.press("Enter");
  await expect(confirm).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await expect(sidebar().getByText(/^Durable recurring prompt · next run /)).toHaveCount(0);
});

test("Esc in the empty composer cancels a self-paced loop's waiting run", async () => {
  await composer().fill("/loop check CI");
  await composer().press("Enter");
  await expect(transcript().getByText(/The first iteration of the self-paced loop/)).toBeVisible({
    timeout: 15_000,
  });
  await showTasks();
  const row = dock().getByRole("listitem", { name: "Self-paced loop: check CI" });
  await expect(row).toBeVisible();
  const loopId = await row.getAttribute("data-schedule-id");
  expect(loopId).toMatch(/^[0-9a-f]{8}$/);
  // The session is idle once the sidebar line says when the loop runs next.
  await expect(sidebar().getByText(/^Self-paced loop · next run \d\d:\d\d/)).toBeVisible();

  await composer().focus();
  await expect(composer()).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("status").filter({ hasText: "Pending wakeup cancelled" }),
  ).toContainText(`Pending wakeup cancelled: the self-paced loop ${loopId} will not run again.`);
  await expect(row).toHaveCount(0);
  await expect(sidebar().getByText(/^Self-paced loop · next run/)).toHaveCount(0);
  // Esc stays the composer's: focus is still in the message box.
  await expect(composer()).toBeFocused();
  expect(pageErrors).toEqual([]);
});
