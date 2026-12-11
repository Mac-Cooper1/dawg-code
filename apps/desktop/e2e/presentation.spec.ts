/**
 * Output styles, the status line and keybindings (Phase 5, Part B), end to end on the real
 * engine, in a home of the test's own:
 *
 * - Settings → General → Output style saves "Explanatory" in `~/.dawg/settings.json`; a new
 *   session's prompt then ends with that style (the scripted model answers only such a prompt).
 * - `~/.dawg/settings.json`'s `statusLine` runs a script that reads the session's JSON on stdin;
 *   what it prints, colours and all, shows under the composer.
 * - `~/.dawg/keybindings.json` binds ⌘J to the command palette: the key opens it, the menu shows
 *   it, Settings → Shortcuts lists it with its file, and a change to the file applies at once.
 *
 * The scripted mock model server stands in for a model (as in hooks-round4.spec.ts).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");

const STYLED = "Answered in the Explanatory style.";

/** Prints the session's output style from the JSON it reads, in green, and a second line. */
const STATUS_SCRIPT = `#!/bin/sh
input=$(cat)
style=$(printf '%s' "$input" | sed -n 's/.*"output_style":{"name":"\\([^"]*\\)".*/\\1/p')
printf '\\033[32mstatus-ok\\033[0m style=%s\\n' "$style"
printf 'second line\\n'
`;

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [{ text: "Plain answer." }],
  lanes: {
    title: { match: { system: "short title" }, replies: [{ text: "Styled" }] },
    // Answered only when the session's prompt ends with the chosen style.
    styled: { match: { system: "# Output style: Explanatory" }, replies: [{ text: STYLED }] },
  },
};

let root: string;
let home: string;
let mock: ChildProcess | null = null;
let app: ElectronApplication | null = null;
let page: Page;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

async function startMockServer(scriptFile: string): Promise<string> {
  const child = spawn(process.execPath, [mockCli, "--script", scriptFile, "--port", "0"], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  mock = child;
  createInterface({ input: child.stderr as NodeJS.ReadableStream }).on("line", (line) => {
    process.stdout.write(`[mock-model] ${line}\n`);
  });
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

async function put(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

const keybindingsFile = () => path.join(home, ".dawg", "keybindings.json");

function keybindings(action: string): string {
  return JSON.stringify({ bindings: [{ context: "Global", bindings: { "cmd+j": action } }] });
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-presentation-"));
  const project = path.join(root, "tally");
  home = path.join(root, "home");
  await put(path.join(project, "README.md"), "# tally\n");
  const script = path.join(home, ".dawg", "statusline.sh");
  await put(script, STATUS_SCRIPT);
  await chmod(script, 0o755);
  // The person's own dawg settings: no consent needed.
  await put(
    path.join(home, ".dawg", "settings.json"),
    JSON.stringify({ statusLine: { type: "command", command: script } }),
  );
  await put(keybindingsFile(), keybindings("dawg:palette.toggle"));
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine, which runs the status line.
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = path.join(root, "data");
  env.HOME = home;
  env.DAWG_TEST_SERVER_URL = serverUrl;

  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  // The folder picker answers with the project instead of opening.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, project);
});

test.afterAll(async () => {
  await app?.close();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
  if (pageErrors.length > 0) console.log(`Errors in the page:\n${pageErrors.join("\n")}`);
});

const transcript = () => page.getByRole("log", { name: "Transcript" });
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const main = () => page.getByRole("main");

async function openSettingsPage(name: string): Promise<void> {
  await page.keyboard.press("Meta+,");
  await page
    .getByRole("navigation", { name: "Settings pages" })
    .getByRole("button", { name })
    .click();
  await expect(main().getByRole("heading", { level: 1 })).toHaveText(name);
}

test("Settings → General saves an output style in dawg's own settings file", async () => {
  await expect(page.getByRole("button", { name: /^New session/ }).first()).toBeVisible({
    timeout: 30_000,
  });
  await openSettingsPage("General");
  const styles = main().getByRole("radiogroup", { name: "Output style" });
  // Listed once the window is connected to the engine.
  await expect(styles.getByRole("radio", { name: "Default" })).toBeChecked({ timeout: 30_000 });
  await expect(styles.getByRole("radio", { name: "Explanatory" })).toHaveAccessibleDescription(
    /Built in/,
  );
  await styles.getByRole("radio", { name: "Explanatory" }).click();
  await expect(main().getByText(/Saved in ~\/\.dawg\/settings\.json\./)).toBeVisible();
  await expect(styles.getByRole("radio", { name: "Explanatory" })).toBeChecked();
  await expect(main().getByText(/takes effect at the next session or compaction/)).toBeVisible();
  // The status line stays: the choice is added to the file, not written over it.
  const saved = JSON.parse(await readFile(path.join(home, ".dawg", "settings.json"), "utf8"));
  expect(saved).toMatchObject({ outputStyle: "Explanatory", statusLine: { type: "command" } });
  await page.getByRole("button", { name: "Back to sessions" }).click();
});

test("a new session shows the status line under the composer and uses the style", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(composer()).toBeVisible();
  const line = page.getByRole("group", { name: "Status line" });
  await expect(line).toContainText("status-ok style=Explanatory", { timeout: 15_000 });
  await expect(line).toContainText("second line");
  // The colour is the theme's, from a class; no escape codes reach the page.
  await expect(line.getByText("status-ok")).toHaveAttribute("class", /fgGreen/);
  await composer().fill("hello");
  await composer().press("Enter");
  await expect(transcript().getByText(STYLED)).toBeVisible({ timeout: 30_000 });
  expect(pageErrors).toEqual([]);
});

test("a key from ~/.dawg/keybindings.json runs its action, and the menu and Shortcuts follow", async () => {
  await page.keyboard.press("Meta+J");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  const accelerator = await app?.evaluate(
    ({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("palette.toggle")?.accelerator ?? null,
  );
  expect(accelerator).toBe("CmdOrCtrl+J");

  await openSettingsPage("Shortcuts");
  const files = main().getByRole("table", { name: "Bindings from the keybindings files" });
  const row = files.getByRole("row").filter({ hasText: "Show the command palette" });
  await expect(row).toContainText("~/.dawg/keybindings.json");
  await expect(main().getByRole("button", { name: "Open keybindings file" })).toBeVisible();

  // A change to the file applies without a restart.
  await writeFile(keybindingsFile(), keybindings("dawg:help.shortcuts"));
  await expect(files.getByRole("row").filter({ hasText: "Keyboard shortcuts" })).toBeVisible({
    timeout: 10_000,
  });
  await page.getByRole("button", { name: "Back to sessions", exact: true }).click();
  await page.keyboard.press("Meta+J");
  await expect(main().getByRole("heading", { level: 1 })).toHaveText("Shortcuts");
  expect(pageErrors).toEqual([]);
});
