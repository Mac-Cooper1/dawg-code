/**
 * Diagnostics, end to end on the unpacked app and the mock engine: main writes its log under the
 * data root with secrets taken out, Help → Export diagnostics… lists what would go in, and Save…
 * writes a zip where the (stubbed) save panel says, with the transcript and crash reports left
 * out by default. A fake crash dump in the data root's crash folder goes in once its box is ticked.
 * Show in Finder is stubbed too, so nothing leaves the test. Settings → General opens the same
 * dialog. HOME and DAWG_HOME are temporary folders: the person's own files are never read.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import type { PreloadApi } from "../src/shared/bridge.ts";

const run = promisify(execFile);
const appDir = path.resolve(import.meta.dirname, "..");

type PreloadWindow = Window & { dawgPreload?: PreloadApi };

/** What main's stubs record, on its global. */
type Recorder = typeof globalThis & { saveAsks?: string[]; shown?: string[] };

/** A stand-in for a minidump, in the crash folder before the app starts. */
const FAKE_DUMP = "e2e-fake.dmp";

/**
 * Made up, in the shape of a real key, and joined when the test runs, so secret scanners don't take
 * it for a leaked one.
 */
const FAKE_KEY = ["sk-proj-", "E2eFakeKeyAbCdEfGhIjKlMnOp0123"].join("");

let app: ElectronApplication;
let page: Page;
let root: string;
let dataRoot: string;
let destination: string;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-diagnostics-e2e-"));
  const home = path.join(root, "home");
  dataRoot = path.join(root, "data");
  destination = path.join(root, "out", "report");
  await mkdir(home, { recursive: true });
  await mkdir(path.dirname(destination), { recursive: true });
  await mkdir(path.join(dataRoot, "crashes"), { recursive: true });
  await writeFile(path.join(dataRoot, "crashes", FAKE_DUMP), "MDMP a fake crash dump\n");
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
  await app.evaluate(
    ({ dialog, shell }, { destination, key }) => {
      const recorder = globalThis as Recorder;
      recorder.saveAsks = [];
      recorder.shown = [];
      dialog.showSaveDialog = ((...args: unknown[]) => {
        const suggested = (args.at(-1) as { defaultPath?: string }).defaultPath ?? "";
        recorder.saveAsks?.push(suggested.slice(suggested.lastIndexOf("/") + 1));
        // Without ".zip": main adds it. Each save gets its own file: report, report-2, …
        const count = recorder.saveAsks?.length ?? 1;
        const filePath = count === 1 ? destination : `${destination}-${count}`;
        return Promise.resolve({ canceled: false, filePath });
      }) as typeof dialog.showSaveDialog;
      shell.showItemInFolder = (file: string) => {
        recorder.shown?.push(file);
      };
      // Something secret printed by main, as a careless line might: the console keeps it, the
      // log file must not.
      console.log(`diagnostics e2e: Authorization: Bearer ${key}`);
    },
    { destination, key: FAKE_KEY },
  );
  // The window sends its menus once it has drawn.
  await expect.poll(() => menuLabel("help.export-diagnostics")).toBe("Export diagnostics…");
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

test("main's log is under the data root, with secrets taken out", async () => {
  const log = path.join(dataRoot, "logs", "main.log");
  await expect
    .poll(async () => (await readFile(log, "utf8").catch(() => "")).includes("diagnostics e2e:"))
    .toBe(true);
  const text = await readFile(log, "utf8");
  expect(text).toContain("diagnostics e2e: Authorization: [redacted]");
  expect(text).not.toContain(FAKE_KEY);
  // Electron's crash dumps folder is under the data root too.
  expect(await app.evaluate(({ app }) => app.getPath("crashDumps"))).toBe(
    path.join(dataRoot, "crashes"),
  );
});

/** The files in a zip, and the folder they are all in. */
async function zipNames(zip: string): Promise<{ top: string; names: string[] }> {
  const names = (await run("/usr/bin/zipinfo", ["-1", zip])).stdout.split("\n").filter(Boolean);
  return { top: names[0]?.split("/")[0] ?? "", names };
}

test("Help → Export diagnostics… lists what goes in, and saves a zip without the transcript or crash reports", async () => {
  await choose("help.export-diagnostics");
  const dialog = page.getByRole("dialog", { name: "Export diagnostics" });
  await expect(dialog).toBeVisible();
  const list = dialog.getByRole("list", { name: "What goes in" });
  await expect(list).toBeVisible();
  for (const title of [
    "Logs",
    "Hardware profile",
    "Versions",
    "Model and runtime settings",
    "Compatibility report",
  ]) {
    await expect(list.getByRole("heading", { level: 3, name: title })).toBeVisible();
  }
  await expect(list.getByRole("heading", { name: "Crash reports" })).toHaveCount(0);
  await expect(dialog.getByText("logs/main.log")).toBeVisible();
  await expect(dialog.getByText(/^Electron \d/)).toBeVisible();
  // The fake dump is offered behind its own box, which starts off; so does the transcript's,
  // when the session shown has one.
  const optional = dialog.getByRole("group", { name: "Left out unless you tick them" });
  const crashBox = optional.getByRole("checkbox", { name: /^Include crash reports/ });
  await expect(crashBox).not.toBeChecked();
  await expect(optional.getByText(`crashes/${FAKE_DUMP}`)).toBeVisible();
  await expect(optional.getByText(/^1 crash report, the newest from /)).toBeVisible();
  const transcriptBox = optional.getByRole("checkbox", {
    name: /^Include this session's transcript/,
  });
  if ((await transcriptBox.count()) > 0) await expect(transcriptBox).not.toBeChecked();

  await dialog.getByRole("button", { name: "Save…" }).click();
  const status = dialog.getByRole("status");
  await expect(status).toContainText("Saved report.zip");
  const recorder = await app.evaluate(() => {
    const recorder = globalThis as Recorder;
    return { saveAsks: recorder.saveAsks ?? [], shown: recorder.shown ?? [] };
  });
  expect(recorder.saveAsks).toEqual([
    expect.stringMatching(/^dawg-code-diagnostics-\d{4}-\d{2}-\d{2}-\d{4}\.zip$/),
  ]);

  const zip = `${destination}.zip`;
  expect((await stat(zip)).size).toBeGreaterThan(0);
  const { top, names } = await zipNames(zip);
  expect(top).toMatch(/^dawg-code-diagnostics-/);
  for (const name of [
    "logs/main.log",
    "hardware.json",
    "versions.json",
    "runtime-settings.json",
    "compatibility.json",
  ]) {
    expect(names).toContain(`${top}/${name}`);
  }
  expect(names.some((name) => name.includes("transcript"))).toBe(false);
  expect(names.some((name) => name.includes("/crashes/"))).toBe(false);
  expect(names.some((name) => name.startsWith("__MACOSX"))).toBe(false);
  const mainLog = (await run("/usr/bin/unzip", ["-p", zip, `${top}/logs/main.log`])).stdout;
  expect(mainLog).toContain("diagnostics e2e: Authorization: [redacted]");
  expect(mainLog).not.toContain(FAKE_KEY);
  const versions = JSON.parse(
    (await run("/usr/bin/unzip", ["-p", zip, `${top}/versions.json`])).stdout,
  );
  expect(versions).toMatchObject({ engineProtocol: 3, packaged: false });

  await dialog.getByRole("button", { name: "Show in Finder" }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as Recorder).shown ?? [])).toEqual([zip]);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
});

test("crash reports go in once their box is ticked", async () => {
  await choose("help.export-diagnostics");
  const dialog = page.getByRole("dialog", { name: "Export diagnostics" });
  const crashBox = dialog.getByRole("checkbox", { name: /^Include crash reports/ });
  await expect(crashBox).not.toBeChecked();
  await crashBox.check();
  await dialog.getByRole("button", { name: "Save…" }).click();
  await expect(dialog.getByRole("status")).toContainText("Saved report-2.zip");
  const { top, names } = await zipNames(`${destination}-2.zip`);
  expect(names).toContain(`${top}/crashes/${FAKE_DUMP}`);
  expect(names.some((name) => name.includes("transcript"))).toBe(false);
  const dump = (
    await run("/usr/bin/unzip", ["-p", `${destination}-2.zip`, `${top}/crashes/${FAKE_DUMP}`])
  ).stdout;
  expect(dump).toBe("MDMP a fake crash dump\n");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
});

test("Settings → General opens it too, and Escape closes it", async () => {
  await choose("settings.open");
  await page
    .getByRole("navigation", { name: "Settings pages" })
    .getByRole("button", { name: "General" })
    .click();
  await page.getByRole("button", { name: "Export diagnostics…" }).click();
  const dialog = page.getByRole("dialog", { name: "Export diagnostics" });
  await expect(dialog.getByRole("list", { name: "What goes in" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  // Focus went back to the button that opened it.
  await expect(page.getByRole("button", { name: "Export diagnostics…" })).toBeFocused();
  expect(pageErrors).toEqual([]);
});
