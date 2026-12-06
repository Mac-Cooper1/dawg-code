/**
 * Plugins end to end (Phase 5, round 5), on the real engine with the scripted mock model server
 * (as in skills.spec.ts). A plugin "e2e-tools" 1.0.0 is made in a temporary folder, in Claude
 * Code's plugin layout: `.claude-plugin/plugin.json`, `commands/hello.md`, and a command hook in
 * `hooks/hooks.json`.
 *
 * - Settings → Plugins previews the folder: the command "/e2e-tools:hello" and the hook's command
 *   are listed, the hook marked as code, and nothing is installed yet.
 * - Installing it lists it as installed and on, copies it into dawg's plugin store and turns it
 *   on in the person's `.dawg` settings file.
 * - A session opened afterwards has "/e2e-tools:hello" in its `/` menu, its source the plugin.
 *
 * Nothing reaches the network: the plugin is a local folder, and HOME and DAWG_HOME are temporary.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

/** The hook's command: printed as the hook's detail in the preview. */
const HOOK_COMMAND = "echo e2e-tools-checked";

/** No prompt is sent; a title lane is there in case the app asks for one. */
const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [],
  lanes: {
    title: { match: { system: "short title" }, replies: [{ text: "Plugins" }] },
  },
};

let root: string;
let home: string;
let dataRoot: string;
let project: string;
let pluginDir: string;
let env: Record<string, string>;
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

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-plugins-"));
  home = path.join(root, "home");
  dataRoot = path.join(root, "data");
  project = path.join(root, "tally");
  pluginDir = path.join(root, "e2e-tools");
  await mkdir(home, { recursive: true });
  await put(path.join(project, "README.md"), "# Tally\n");

  await put(
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify(
      { name: "e2e-tools", version: "1.0.0", description: "Tools for the plugins test" },
      null,
      2,
    )}\n`,
  );
  await put(
    path.join(pluginDir, "commands", "hello.md"),
    "---\ndescription: Say hello from the plugin\n---\nSay hello to the person.\n",
  );
  await put(
    path.join(pluginDir, "hooks", "hooks.json"),
    `${JSON.stringify(
      {
        hooks: {
          PostToolUse: [
            { matcher: "Write|Edit", hooks: [{ type: "command", command: HOOK_COMMAND }] },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );

  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine, which installs plugins.
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = dataRoot;
  // A home of its own: the person's plugins and settings stay out of the test, and the install
  // writes the temporary `.dawg/settings.json`.
  env.HOME = home;
  env.DAWG_CREDENTIAL_STORE = "file";
  env.GIT_CONFIG_NOSYSTEM = "1";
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

const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const main = () => page.getByRole("main");

test("Settings → Plugins previews a folder's plugin and installs nothing yet", async () => {
  // A first session, so the project is known to the page.
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(composer()).toBeVisible();

  await page.keyboard.press("Meta+K");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await palette.getByRole("combobox", { name: "Search actions and sessions" }).fill("plugins");
  await expect(palette.getByRole("option", { name: /^Settings: Plugins/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(main().getByRole("heading", { level: 1 })).toHaveText("Plugins");
  await expect(main().getByRole("combobox", { name: "Project" })).toHaveValue(project);

  await main().getByRole("textbox", { name: "Plugin" }).fill(pluginDir);
  await main().getByRole("button", { name: "Preview", exact: true }).click();
  const contents = main().getByRole("list", { name: "What e2e-tools holds" });
  await expect(contents).toBeVisible({ timeout: 30_000 });
  await expect(contents.getByText("/e2e-tools:hello", { exact: true })).toBeVisible();
  const hook = contents.getByRole("listitem").filter({ hasText: HOOK_COMMAND });
  await expect(hook).toBeVisible();
  await expect(hook).toContainText("PostToolUse");
  await expect(hook).toContainText("Runs code");
  await expect(main()).toContainText("Installing approves the part marked “Runs code”");
  // Nothing is installed by a preview.
  await expect(main().getByRole("switch", { name: "e2e-tools" })).toHaveCount(0);
  await expect(
    stat(path.join(dataRoot, "plugins", "cache", "direct", "e2e-tools")),
  ).rejects.toThrow();
});

test("installing it lists it as installed and on, in the store and the settings file", async () => {
  await main().getByRole("button", { name: "Install for you, in every project" }).click();
  await expect(main().getByRole("status")).toContainText("Sessions opened from now on have it.", {
    timeout: 30_000,
  });
  await expect(main().getByRole("list", { name: "What e2e-tools holds" })).toHaveCount(0);

  const installed = main().getByRole("list", { name: "Installed plugins" });
  await expect(installed).toContainText("e2e-tools@direct");
  await expect(installed).toContainText("installed by dawg");
  await expect(installed.getByRole("switch", { name: "e2e-tools" })).toBeChecked();

  const cached = path.join(dataRoot, "plugins", "cache", "direct", "e2e-tools", "1.0.0");
  expect((await stat(path.join(cached, "commands", "hello.md"))).isFile()).toBe(true);
  const settings = JSON.parse(
    await readFile(path.join(home, ".dawg", "settings.json"), "utf8"),
  ) as { enabledPlugins?: Record<string, unknown> };
  expect(settings.enabledPlugins).toMatchObject({ "e2e-tools@direct": true });
});

test("a session opened afterwards has the plugin's command, its source the plugin", async () => {
  await page.getByRole("button", { name: "Back to sessions" }).click();
  // A second session in the project: the first one opened before the plugin was installed, and
  // a session reads its plugins when it opens. Its row is the second untitled one.
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  const untitled = sidebar.getByRole("button", { name: /^New session, / });
  await expect(untitled).toHaveCount(1);
  await sidebar
    .getByRole("button", { name: /^New session in / })
    .first()
    .click();
  await expect(untitled).toHaveCount(2);
  await expect(composer()).toBeVisible();
  await composer().fill("/");
  const menu = page.getByRole("listbox", { name: "Commands" });
  await expect(menu).toBeVisible();
  const hello = menu.getByRole("option", {
    name: /^\/e2e-tools:hello, the e2e-tools plugin's command/,
  });
  await expect(hello).toBeVisible({ timeout: 15_000 });
  await expect(hello).toContainText("plugin");
  await composer().fill("");
  expect(pageErrors).toEqual([]);
});
