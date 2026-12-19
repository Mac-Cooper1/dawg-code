/**
 * Work handed over without waiting (Phase 6, milestone 14), dark and light, as the owner approved
 * the mockup's `start=send` and `start=nowait`:
 *
 * - "Send to a dawg…" on the mock engine, with the mockup's team of five: in the coding session
 *   "Flaky CSV import test", the composer's words go to Scout from the button beside Send, chosen
 *   from the keyboard, and the transcript says they were sent. The palette offers it too.
 * - A handoff that does not wait on the real engine, against the scripted mock model server: Rex
 *   hands work to Biscuit and Scout without waiting, and its turn ends at once. Scout already has
 *   a run of its own waiting on the person, so Rex's message waits behind it in Scout's inbox.
 *   Biscuit's run starts once the person's model has been quiet a while, and its report wakes Rex.
 *
 * Screenshots go to e2e/screenshots/dawgs (DAWG_SHOTS names another folder), named `nowait-…`.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { closeUnasked } from "./quit.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");
const dawgCli = path.join(repoRoot, "packages", "cli", "src", "main.ts");
const shotDir = process.env.DAWG_SHOTS ?? path.join(import.meta.dirname, "screenshots", "dawgs");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

const DRAFT =
  "Find out how other apps read a date like 03/04 in a CSV file, and whether they let people choose.";

const ASK =
  "Have Biscuit rewrite the front page of the docs site in plain words while we finish the release. No rush. And Scout could find two good examples from other apps.";
const BISCUIT_ASKED =
  "Rewrite the front page of the docs site in plain words. Start with what Tally does. Keep the install steps, on a page of their own.";
const SCOUT_ASKED =
  "Find two help pages from other apps that explain splitting a bill well, for Biscuit to compare against.";
const REX_SENT =
  "Neither has to hold us up. I sent both without waiting, so we can go on; each report comes back here when it is done.";
const BISCUIT_REPORT =
  "The front page is half as long and starts with what Tally does, in one sentence. The install steps moved to their own page. It is in `docs/index.md` in my folder.";
const REX_WOKEN =
  "Biscuit's new front page is in its folder, as `docs/index.md`: half as long, and it opens with what Tally does. Want Juniper to read it before it goes up?";

const lane = (handle: string) => ({ system: `(@${handle}). Your role` });

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    title: {
      match: { system: "short title" },
      replies: Array.from({ length: 20 }, () => ({ text: "Docs front page" })),
    },
    // Scout's own run, sent from a terminal before: it asks to write outside its home, and waits.
    scout: {
      match: lane("scout"),
      replies: [
        {
          toolCalls: [
            { name: "Write", arguments: { file_path: "/tmp/outside.md", content: "x\n" } },
          ],
        },
        { text: "Done." },
        { text: "Two good pages." },
      ],
    },
    biscuit: {
      match: lane("biscuit"),
      replies: [{ text: BISCUIT_REPORT }],
    },
    rex: {
      match: lane("rex"),
      replies: [
        {
          toolCalls: [
            {
              name: "DawgSend",
              arguments: { to: "biscuit", message: BISCUIT_ASKED, wait: false },
            },
            { name: "DawgSend", arguments: { to: "scout", message: SCOUT_ASKED, wait: false } },
          ],
        },
        { text: REX_SENT },
        { text: REX_WOKEN },
      ],
    },
  },
};

let app: ElectronApplication | null = null;
let page: Page;
let mock: ChildProcess | null = null;
const problems: string[] = [];

test.describe.configure({ mode: "serial" });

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

async function launch(env: Record<string, string>): Promise<void> {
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
}

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_MOCK_DAWGS;
  return env;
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

test.describe("Send to a dawg… in a coding session, on the mock engine", () => {
  let home: string;
  test.beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "dawg-send-"));
    const env = baseEnv();
    env.DAWG_HOME = home;
    env.HOME = path.join(home, "home");
    await mkdir(env.HOME, { recursive: true });
    env.DAWG_ENGINE = "mock";
    env.DAWG_MOCK_SPEED = "20";
    env.DAWG_MOCK_DAWGS = "five";
    await launch(env);
    await page
      .getByRole("button", { name: "Dismiss" })
      .first()
      .click({ timeout: 10_000 })
      .catch(() => {});
  });
  test.afterAll(async () => {
    await closeUnasked(app);
    app = null;
    await rm(home, { recursive: true, force: true });
  });

  test("the composer's words go to the dawg chosen, and the transcript says so", async () => {
    await page.getByRole("button", { name: /^Flaky CSV import test/ }).click();
    const field = page.getByRole("textbox", { name: "Message to dawg" });
    await field.fill(DRAFT);
    await page.getByRole("button", { name: "More ways to send" }).click();
    const dialog = page.getByRole("dialog", { name: "Send to a dawg" });
    await expect(dialog).toBeVisible();
    // From the keyboard: down to Scout, the researcher.
    const rex = dialog.getByRole("option", { name: /^Rex/ });
    await expect(rex).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(dialog.getByRole("option", { name: /^Scout/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(dialog.getByRole("button", { name: "Send to Scout" })).toBeVisible();
    await shoot("nowait-40-send");

    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(field).toHaveValue("");
    const line = page.getByText(/^You sent this to Scout: “Find out how other apps/);
    await expect(line).toBeVisible();
    await shoot("nowait-41-sent");

    // The palette offers it too, and Esc closes it again.
    await field.fill("Check the dates in the other CSV files too.");
    await page.keyboard.press("Meta+K");
    await page.keyboard.type("Send to a dawg");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("option", { name: /^Scout/ })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
});

test.describe("a handoff that does not wait, on the real engine", () => {
  let root: string;
  let env: Record<string, string>;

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

  test.beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "dawg-nowait-real-"));
    const home = path.join(root, "home");
    await mkdir(home);
    const scriptFile = path.join(root, "script.json");
    await writeFile(scriptFile, JSON.stringify(SCRIPT));
    const serverUrl = await startMockServer(scriptFile);
    env = baseEnv();
    delete env.DAWG_ENGINE; // The real engine.
    delete env.DAWG_MOCK_SPEED;
    env.DAWG_HOME = path.join(root, "data");
    env.HOME = home;
    env.DAWG_TEST_SERVER_URL = serverUrl;
    dawgs("new", "Rex", "--from", "lead");
    dawgs("new", "Scout", "--from", "researcher");
    dawgs("new", "Biscuit", "--from", "writer");
    dawgs("new", "Juniper", "--from", "reviewer");
    dawgs("grant", "rex", "--dawg", "scout");
    dawgs("grant", "rex", "--dawg", "biscuit");
    // Scout's own work, from a terminal: it will wait on the person, ahead of Rex's message.
    dawgs("send", "scout", "Tidy the notes about the 0.9 release.");
    await launch(env);
  });
  test.afterAll(async () => {
    await closeUnasked(app);
    app = null;
    mock?.kill("SIGTERM");
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("Rex goes on at once, and Biscuit's report wakes it", async () => {
    const sidebar = page.getByRole("navigation", { name: "Dawgs" });
    const row = (name: string) => sidebar.getByRole("button", { name: new RegExp(`^${name}, `) });
    const log = page.getByRole("main").getByRole("log", { name: "Transcript" });
    const teammate = (name: string) => log.getByRole("article", { name: new RegExp(`^${name}: `) });
    await page.getByRole("button", { name: /^Dawgs/ }).click();
    // Scout's run asks the person and waits.
    await expect(row("Scout")).toHaveAccessibleName(/Needs you/, { timeout: 30_000 });
    await row("Rex").click();
    const field = page.getByRole("textbox", { name: "Message to Rex" });
    await field.fill(ASK);
    await field.press("Enter");

    // Rex's turn ends at once: both are handed over, and wait in their inboxes.
    await expect(log.getByText(REX_SENT)).toBeVisible({ timeout: 30_000 });
    await expect(log.getByText(/handed work to Biscuit and Scout, without waiting/)).toBeVisible();
    await expect(teammate("Scout")).toHaveAccessibleName("Scout: In its inbox");
    await expect(
      teammate("Scout").getByText(
        "In Scout’s inbox, behind one message. It starts when Scout is free.",
      ),
    ).toBeVisible();
    await expect(teammate("Biscuit").getByText(BISCUIT_ASKED)).toBeVisible();
    await shoot("nowait-42-handed");

    // Once the person's model has been quiet a while, Biscuit works, and its report wakes Rex.
    await expect(teammate("Biscuit")).toHaveAccessibleName(/^Biscuit: Report at /, {
      timeout: 90_000,
    });
    await expect(teammate("Biscuit").getByText(/The front page is half as long/)).toBeVisible();
    await expect(log.getByText(/^Biscuit’s report came at .+, and Rex was told\.$/)).toBeVisible({
      timeout: 30_000,
    });
    await expect(log.getByText(/Want Juniper to read it before it goes up/)).toBeVisible({
      timeout: 30_000,
    });
    // Scout's is still behind its own run, which waits on the person.
    await expect(teammate("Scout")).toHaveAccessibleName("Scout: In its inbox");
    await shoot("nowait-43-report");
  });
});
