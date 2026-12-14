// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the plugin writes ${user_config.region} literally
/**
 * A plugin's values end to end (round 9), on the real engine with the scripted mock model server
 * (as plugins.spec.ts). A plugin "deploy-kit" 1.0.0 is made in a temporary folder: its manifest
 * asks for a region and a sensitive token (`userConfig`), stays off once installed
 * (`defaultEnabled: false`), and its `bin/` holds a command.
 *
 * - Settings → Plugins previews it: the values it asks for and the command it adds are listed.
 * - Installed, it is off and marked as needing values.
 * - Turning it on from the keyboard opens the values dialog first; the values are typed, the token
 *   unechoed, and Enter saves them and turns the plugin on.
 * - The region is in dawg's data folder, the token only in its credential store (the file store
 *   here), and nothing is written under the project or a `.claude` folder.
 *
 * Nothing reaches the network: the plugin is a local folder, and HOME and DAWG_HOME are temporary.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

/** No prompt is sent; a title lane is there in case the app asks for one. */
const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [],
  lanes: {
    title: { match: { system: "short title" }, replies: [{ text: "Plugin values" }] },
  },
};

/** A made-up token, assembled at run time. */
const TOKEN = ["e2e", "token", "4821"].join("-");

let root: string;
let home: string;
let dataRoot: string;
let project: string;
let pluginDir: string;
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

async function put(file: string, text: string, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, mode === undefined ? {} : { mode });
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-plugin-values-"));
  home = path.join(root, "home");
  dataRoot = path.join(root, "data");
  project = path.join(root, "tally");
  pluginDir = path.join(root, "deploy-kit");
  await mkdir(home, { recursive: true });
  await put(path.join(project, "README.md"), "# Tally\n");

  await put(
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify(
      {
        name: "deploy-kit",
        version: "1.0.0",
        description: "Deploys from a session",
        defaultEnabled: false,
        userConfig: {
          region: {
            type: "string",
            title: "Region",
            description: "Where it deploys",
            required: true,
          },
          token: {
            type: "string",
            title: "API token",
            description: "The key for the deploy service",
            sensitive: true,
            required: true,
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  await put(
    path.join(pluginDir, "skills", "ship", "SKILL.md"),
    "---\ndescription: Ship the build\n---\nShip the build to ${user_config.region}.\n",
  );
  await put(
    path.join(pluginDir, "bin", "deploy-kit-hello"),
    "#!/bin/sh\necho hello from deploy-kit\n",
    0o755,
  );

  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine, which keeps the values.
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = dataRoot;
  env.HOME = home;
  // Sensitive values go to a file in the temporary data folder, never to the Keychain.
  env.DAWG_CREDENTIAL_STORE = "file";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.DAWG_TEST_SERVER_URL = serverUrl;

  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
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

test("the preview lists the values it asks for and the command it adds", async () => {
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

  const source = main().getByRole("textbox", { name: "Plugin" });
  await source.focus();
  await page.keyboard.type(pluginDir);
  await page.keyboard.press("Enter");
  await expect(main().getByRole("list", { name: "What deploy-kit holds" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(main()).toContainText(
    "Asks for 2 values; none of its parts run until these are set: Region, API token.",
  );
  await expect(main()).toContainText("deploy-kit-hello");

  const install = main().getByRole("button", { name: "Install for you, in every project" });
  await install.focus();
  await page.keyboard.press("Enter");
  await expect(main().getByRole("status")).toContainText("stays off until you turn it on", {
    timeout: 30_000,
  });
  const installed = main().getByRole("list", { name: "Installed plugins" });
  await expect(installed.getByRole("switch", { name: "deploy-kit" })).not.toBeChecked();
  await expect(installed).toContainText("Needs values");
});

test("turning it on from the keyboard asks for its values first, then turns it on", async () => {
  const toggle = main().getByRole("switch", { name: "deploy-kit" });
  await toggle.focus();
  await page.keyboard.press("Space");
  const dialog = page.getByRole("dialog", { name: "deploy-kit needs values" });
  await expect(dialog).toBeVisible();
  // Focus starts in the first field.
  await expect(dialog.getByRole("textbox", { name: /Region/ })).toBeFocused();
  await page.keyboard.type("eu-west");
  await page.keyboard.press("Tab");
  const token = dialog.getByLabel(/API token/);
  await expect(token).toBeFocused();
  await expect(token).toHaveAttribute("type", "password");
  await page.keyboard.type(TOKEN);
  await page.keyboard.press("Enter");

  await expect(dialog).toHaveCount(0, { timeout: 15_000 });
  await expect(main().getByRole("status")).toContainText("Turned deploy-kit@direct on", {
    timeout: 15_000,
  });
  await expect(toggle).toBeChecked();
  await expect(main().getByRole("list", { name: "Installed plugins" })).not.toContainText(
    "Needs values",
  );
  // The page never shows the token.
  expect(await page.content()).not.toContain(TOKEN);
});

test("the region is in dawg's data folder, the token only in its credential store", async () => {
  const config = await readFile(path.join(dataRoot, "plugins", "config.json"), "utf8");
  expect(JSON.parse(config)).toMatchObject({
    plugins: { "deploy-kit@direct": { options: { region: "eu-west" }, sensitive: ["token"] } },
  });
  expect(config).not.toContain(TOKEN);
  expect(await readFile(path.join(dataRoot, "plugin-secrets.json"), "utf8")).toContain(TOKEN);
  // Not in any file of the project or the person's settings, and no `.claude` folder written.
  for (const file of await filesUnder(project)) {
    expect(await readFile(file, "utf8")).not.toContain(TOKEN);
  }
  expect(await readFile(path.join(home, ".dawg", "settings.json"), "utf8")).not.toContain(TOKEN);
  expect(await exists(path.join(project, ".claude"))).toBe(false);
  expect(await exists(path.join(home, ".claude"))).toBe(false);
  expect(pageErrors).toEqual([]);
});
