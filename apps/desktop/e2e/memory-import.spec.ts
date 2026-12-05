/**
 * Importing Claude Code's auto memory for a project end to end (Phase 4, round 4), on the real
 * engine. The temporary home has Claude Code's memory for the project
 * (`~/.claude/projects/<project>/memory/`: a MEMORY.md index and a topic file):
 *
 * - `/memory import` in a session's composer opens Settings → Project setup on the import,
 *   which shows each file with its size and what happens to it, and the index lines; Cancel
 *   copies nothing;
 * - the report lists Claude Code's memory as available to import, with Import… beside it, and
 *   Import copies it into dawg's memory for the project; the report then says it was imported;
 * - Claude Code's folder is only read: nothing in it changes.
 *
 * The scripted mock model server stands in for a model (as in compat-report.spec.ts); nothing
 * here asks it anything.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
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

const INDEX = "- [Testing](testing.md) — run `uv run pytest -q` before saying done\n";
const TESTING = "Run the whole suite, not one file, before saying a change is done.\n";

let root: string;
let project: string;
let dataRoot: string;
let claudeMemory: string;
let mock: ChildProcess | null = null;
let app: ElectronApplication | null = null;
let page: Page;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

/** Starts the mock model server and resolves with its OpenAI root. */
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

/** Each file under a folder with its text, to see that nothing in it changed. */
async function contents(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = await readFile(file, "utf8");
  }
  return out;
}

test.beforeAll(async () => {
  // Links resolved (macOS's /var is /private/var), as Claude Code keys the folder it runs in.
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-memory-import-")));
  project = path.join(root, "tally");
  dataRoot = path.join(root, "data");
  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  await put(path.join(project, "README.md"), "# Tally\n");
  // Claude Code's memory for the project, where its docs say it is: the path with every
  // character but a letter or digit as "-".
  claudeMemory = path.join(
    home,
    ".claude",
    "projects",
    project.replace(/[^A-Za-z0-9]/g, "-"),
    "memory",
  );
  await put(path.join(claudeMemory, "MEMORY.md"), INDEX);
  await put(path.join(claudeMemory, "testing.md"), TESTING);

  const scriptFile = path.join(root, "script.json");
  await writeFile(
    scriptFile,
    JSON.stringify({ server: { model: "e2e-model", contextWindow: 32_768 }, replies: [] }),
  );
  const serverUrl = await startMockServer(scriptFile);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine, which reads and writes the folders above.
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = dataRoot;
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

const main = () => page.getByRole("main");
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const ITEM = "Claude Code's auto memory for this project";
const TITLE = "Import Claude Code’s memory for tally?";

test("/memory import opens Settings → Project setup on what the import would copy", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(composer()).toBeVisible({ timeout: 30_000 });
  await composer().fill("/memory import");
  await composer().press("Enter");

  const dialog = page.getByRole("alertdialog", { name: TITLE });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  const files = dialog.getByRole("list", { name: "What the import does" }).getByRole("listitem");
  await expect(files).toHaveText([
    `MEMORY.md ${Buffer.byteLength(INDEX)} bytes1 line added to dawg’s MEMORY.md`,
    `testing.md ${Buffer.byteLength(TESTING)} bytesCopied`,
  ]);
  await expect(dialog.getByRole("figure", { name: /^Lines for dawg’s MEMORY.md/ })).toHaveText(
    /- \[Testing\]\(testing\.md\) — run `uv run pytest -q` before saying done/,
  );
  // Cancel copies nothing; the report still offers it.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  // Behind the dialog: Settings → Project setup, on the session's project.
  await expect(main().getByRole("heading", { level: 1 })).toHaveText("Project setup");
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveValue(project);
  const offered = main().getByRole("region", { name: /^Not supported/ });
  await expect(offered.getByText(ITEM, { exact: true })).toBeVisible();
  await expect(
    offered.getByText(
      "Available to import into dawg's memory for this project: /memory import, or Import in Settings → Project setup. dawg never reads Claude Code's folder for a session.",
    ),
  ).toBeVisible();
  expect(
    (await readdir(dataRoot, { recursive: true })).filter((file) =>
      /(^|[\\/])memory[\\/]testing\.md$/.test(file),
    ),
  ).toEqual([]);
});

test("Import… beside it copies the memory into dawg's, and Claude Code's stays as it was", async () => {
  const before = await contents(claudeMemory);
  const offered = main().getByRole("region", { name: /^Not supported/ });
  const importButton = offered.getByRole("button", { name: "Import…" });
  await importButton.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog", { name: TITLE });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Import" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(main().getByRole("status")).toHaveText(
    "Copied 1 file into dawg’s memory and added 1 line to its MEMORY.md. Sessions see them from their next start.",
  );

  // The report says it was imported, and offers it no more.
  const loaded = main().getByRole("region", { name: /^Loaded/ });
  await expect(loaded.getByText(ITEM, { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(
    loaded.getByText(/^Imported into dawg's memory for this project on \d{4}-\d{2}-\d{2}\./),
  ).toBeVisible();
  await expect(main().getByRole("button", { name: "Import…" })).toHaveCount(0);

  // dawg's memory for the project has the copy and the index line, under its heading.
  const copies = (await readdir(dataRoot, { recursive: true })).filter((file) =>
    /(^|[\\/])memory[\\/]testing\.md$/.test(file),
  );
  expect(copies).toHaveLength(1);
  const memory = path.join(dataRoot, path.dirname(copies[0] as string));
  expect(await readFile(path.join(memory, "testing.md"), "utf8")).toBe(TESTING);
  expect(await readFile(path.join(memory, "MEMORY.md"), "utf8")).toMatch(
    /## Imported from Claude Code's memory \(\d{4}-\d{2}-\d{2}\)\n\n- \[Testing\]\(testing\.md\) — run `uv run pytest -q` before saying done\n$/,
  );
  // Claude Code's folder is only read.
  expect(await contents(claudeMemory)).toEqual(before);
  expect(pageErrors).toEqual([]);
});
