/**
 * The packaged app end to end: a Dawg Code.app built by `pnpm --filter @dawg/desktop package`
 * (packaging/package.ts), launched as it ships, through Playwright's Electron support. Runs only
 * when DAWG_PACKAGED_APP names the .app, for example
 *
 *   DAWG_PACKAGED_APP="$PWD/dist/mac/Dawg Code.app" pnpm exec playwright test e2e/packaged.spec.ts
 *
 * and is skipped otherwise (the other specs drive the unpacked build in out/).
 *
 * The app runs with a temporary HOME, DAWG_HOME and TMPDIR, PATH limited to the system's own
 * folders (so a ripgrep found must be the bundled one), and DAWG_ENGINE=mock, which a packaged
 * app ignores. It checks that the window opens on the real engine; that a session's agent
 * searches with the bundled ripgrep and runs a command in the sandbox (the engine host and the
 * sandbox runtime work from inside app.asar); that a terminal spawns through node-pty's bundled
 * build; that a rewind puts a turn's files back (round 8: the engine host runs the restore's
 * helper, Electron as Node with its source passed by `-e`, from the hardened app); that
 * llama-server runs from the bundle with its libraries, started as main starts it
 * (through the watchdog, Electron running as Node from app.asar); that the app menu opens the
 * third-party notices; and that nothing is left in the person's real home. The one thing a run
 * writes there, the app's macOS preferences, is checked and taken away again (preferencesFile).
 *
 * Phase 6, milestone 20: and that Dawgs works in it. Two dawgs are made in the Dawgs tab, one hands
 * work to the other (whose file tool writes through the sandbox, from the packaged engine host),
 * both talk in a group chat, and a job the person approves is run now and reports. Then quitting
 * asks about the job and leaves no process. The menu bar item, login item, sleep blocker and power
 * are main's stand-ins here too (main/away/system.ts: DAWG_TEST_SERVER_URL is set), and a
 * notification is recorded in place of shown.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  access,
  constants,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { endLeftOver, leftOver, processesOf } from "./processes.ts";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");

const packagedApp = process.env.DAWG_PACKAGED_APP?.trim() ?? "";
const resources = path.join(packagedApp, "Contents", "Resources");
const executable = path.join(packagedApp, "Contents", "MacOS", "Dawg Code");

const MARKER = "packaged-needle-4217";
const ANSWER = "The bundled programs all answered.";
const README = "# A packaged-app test\n";
const EDIT_PROMPT = "Edit the readme and make a file.";
const EDITED = "The readme is edited and a file is made.";

/** What the dawgs are asked and say (milestone 20). */
const HAND_OVER = "What changed since 0.8? Have someone look.";
const SCOUT_ASKED = "List what changed since 0.8, in changes.md.";
const SCOUT_ANSWER = "Three changes since 0.8, in changes.md.";
const REX_ANSWER = "Scout found three changes since 0.8.";
const GROUP_ASK = "What could trip people up in 0.9?";
const GROUP_LEAD = "The import, I think. @scout, what did you see?";
const GROUP_SCOUT = "Dates with the day first are read the wrong way round.";
const GROUP_CLOSE = "So: warn about dates in the import.";
const JOB_ASK = "Every Monday at nine, check our dependencies.";
const JOB_PROMPT = "Check the dependencies for new versions. Say which matter.";
const JOB_MADE = "It is in my Jobs.";
const JOB_ANSWER = "Two have new versions; one matters.";
/** A dawg's requests, told by who its system message says it is. */
const dawgLane = (handle: string) => ({ system: `(@${handle}). Your role` });

let root: string;
let project: string;
let outside: string;
let env: Record<string, string>;
let mock: ChildProcess | null = null;
let app: ElectronApplication | null = null;
let page: Page;
let appId: string;
/** This person's own temporary folder (macOS's, not the test's). */
let systemTemp: string;
/** Everything main and the engine host printed. */
let appOutput = "";
const pageErrors: string[] = [];
/** The person's real files the app could write to, as they were before it ran. */
let realHomeBefore: Map<string, string>;

test.describe.configure({ mode: "serial" });
test.skip(
  packagedApp === "",
  "Set DAWG_PACKAGED_APP to a built Dawg Code.app (pnpm --filter @dawg/desktop package).",
);

/**
 * The account's own home, from the system's user records rather than HOME: where macOS puts an
 * app's things whatever HOME says.
 */
const realHome = userInfo().homedir;

/**
 * The app's macOS preferences. macOS's preferences daemon writes them, not the app, so they go
 * to the account's own home whatever HOME says. Electron sets a few there on every launch, before
 * any of the app's code runs (NSTreatUnknownArgumentsAsOpen and the text direction), and other
 * parts of macOS add their own (StoreKit's SKPurchaseIntentUpdatesLastChecked on newer versions),
 * so the first launch on an account makes this file. dawg keeps nothing of its own in it.
 */
function preferencesFile(): string {
  return path.join(realHome, "Library", "Preferences", `${appId}.plist`);
}

/**
 * A preference of macOS's or Chromium's own. They name theirs in UpperCamelCase, most with a
 * framework's prefix (NS…, SK…, Apple…), or com.apple.…; a key of dawg's would be lowerCamelCase
 * like its settings. dawg sets no preferences at all, so this only has to tell the two apart.
 */
const SYSTEM_PREFERENCE = /^_?([A-Z]|com\.apple\.)/;

/**
 * The names in the app's preferences, read through the daemon, which can know them before the
 * file does.
 */
function preferenceNames(): string[] {
  const plist = execFileSync("/usr/bin/defaults", ["export", appId, "-"]);
  const json = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
    input: plist,
    encoding: "utf8",
  });
  return Object.keys(JSON.parse(json) as Record<string, unknown>).sort();
}

/**
 * Takes the app's preferences away again if this run made them. First through the daemon, so it
 * forgets the values too; that leaves an empty file, which goes next (again if the daemon writes
 * it late). Leaves alone a file that was there before the run.
 */
async function forgetPreferencesThisRunMade(): Promise<void> {
  if (!appId || realHomeBefore?.get(preferencesFile()) !== "absent") return;
  if (preferenceNames().length > 0) {
    spawnSync("/usr/bin/defaults", ["delete", appId], { stdio: "ignore" });
  }
  const file = preferencesFile();
  for (let attempt = 0; attempt < 20; attempt++) {
    await rm(file, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!existsSync(file)) return;
  }
  throw new Error(`${file} keeps coming back`);
}

/** Where the app, by its name, its profile's (`dawg-code`) or this bundle id keeps things in a home, if it does. */
function realHomeCandidates(): string[] {
  const library = path.join(realHome, "Library");
  return [
    path.join(realHome, ".dawg"),
    path.join(realHome, ".claude"),
    path.join(realHome, ".claude.json"),
    ...["Dawg Code", "dawg-code", appId, "Electron"].map((name) =>
      path.join(library, "Application Support", name),
    ),
    ...["Dawg Code", "dawg-code", appId, `${appId}.ShipIt`].map((name) =>
      path.join(library, "Caches", name),
    ),
    preferencesFile(),
    path.join(library, "Saved Application State", `${appId}.savedState`),
    path.join(library, "HTTPStorages", appId),
    path.join(library, "WebKit", appId),
    path.join(library, "Logs", "Dawg Code"),
    // Where the notices copy would go if the app ignored TMPDIR.
    path.join(systemTemp, "dawg-code-notices"),
  ];
}

/** Whether each candidate is there, and when it last changed. Reads no file's contents. */
async function snapshotRealHome(): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  for (const file of realHomeCandidates()) {
    try {
      const info = await lstat(file);
      snapshot.set(file, `${info.isDirectory() ? "folder" : "file"} ${info.mtimeMs}`);
    } catch {
      snapshot.set(file, "absent");
    }
  }
  return snapshot;
}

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

/** The one architecture the app was packaged for: the runtime folder it carries. */
async function bundledArch(): Promise<string> {
  const arches = await readdir(path.join(resources, "runtime"));
  expect(arches).toHaveLength(1);
  return arches[0] as string;
}

test.beforeAll(async () => {
  expect(existsSync(executable), `${executable} is not there`).toBe(true);
  appId = execFileSync(
    "/usr/bin/plutil",
    [
      "-extract",
      "CFBundleIdentifier",
      "raw",
      "-o",
      "-",
      path.join(packagedApp, "Contents", "Info.plist"),
    ],
    { encoding: "utf8" },
  ).trim();
  systemTemp = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
    encoding: "utf8",
  }).trim();
  realHomeBefore = await snapshotRealHome();

  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-packaged-")));
  project = path.join(root, "project");
  outside = path.join(root, "outside");
  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(path.join(root, "tmp"), { recursive: true });
  await put(path.join(project, "README.md"), README);
  await put(path.join(project, "src", "marker.ts"), `export const marker = "${MARKER}";\n`);
  // The project's personal file turns the sandbox on, with sandboxed commands allowed.
  await put(
    path.join(project, ".dawg", "settings.local.json"),
    JSON.stringify({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true } }),
  );
  // Edits run without a card, so the rewind test is about putting them back (as rewind.spec.ts).
  await put(
    path.join(project, ".dawg", "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
  );
  const script = {
    server: { model: "e2e-model", contextWindow: 32_768 },
    replies: [
      {
        toolCalls: [
          {
            id: "call_grep",
            name: "Grep",
            arguments: { pattern: "packaged-needle-[0-9]+", path: project, output_mode: "content" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_escape",
            name: "Bash",
            arguments: {
              command: `echo hi > '${path.join(outside, "escaped.txt")}'`,
              description: "Write outside the project",
            },
          },
        ],
      },
      { text: ANSWER },
      // The rewind test's turn: edit the readme, make a file.
      {
        toolCalls: [
          {
            id: "call_read",
            name: "Read",
            arguments: { file_path: path.join(project, "README.md") },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_edit",
            name: "Edit",
            arguments: {
              file_path: path.join(project, "README.md"),
              old_string: "A packaged-app test",
              new_string: "Edited in the packaged app",
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_write",
            name: "Write",
            arguments: { file_path: path.join(project, "src", "made.ts"), content: "export {};\n" },
          },
        ],
      },
      { text: EDITED },
    ],
    lanes: {
      title: {
        match: { system: "short title" },
        replies: Array.from({ length: 20 }, () => ({ text: "Packaged" })),
      },
      rex: {
        match: dawgLane("rex"),
        replies: [
          { toolCalls: [{ name: "DawgSend", arguments: { to: "scout", message: SCOUT_ASKED } }] },
          { text: REX_ANSWER },
          // The group chat: the lead, then, once Scout has spoken, the lead again.
          { text: GROUP_LEAD },
          { text: GROUP_CLOSE },
          {
            toolCalls: [
              {
                name: "CronCreate",
                arguments: {
                  cron: "0 9 * * 1",
                  prompt: JOB_PROMPT,
                  durable: true,
                  name: "Weekly check",
                },
              },
            ],
          },
          { text: JOB_MADE },
          // The job's run.
          { text: JOB_ANSWER },
        ],
      },
      scout: {
        match: dawgLane("scout"),
        replies: [
          {
            toolCalls: [
              {
                name: "Write",
                arguments: { file_path: "changes.md", content: "Tips. Currencies. Refunds.\n" },
              },
            ],
          },
          { text: SCOUT_ANSWER },
          { text: GROUP_SCOUT },
        ],
      },
    },
  };
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(script));
  const serverUrl = await startMockServer(scriptFile);

  env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.DAWG_RG_PATH;
  delete env.DAWG_RUNTIME_BIN;
  // A packaged app runs the real engine whatever this says.
  env.DAWG_ENGINE = "mock";
  env.DAWG_HOME = path.join(root, "data");
  env.HOME = home;
  env.TMPDIR = `${path.join(root, "tmp")}/`;
  // No ripgrep on the way: Grep must find the app's own.
  env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  env.SHELL = "/bin/zsh";
  env.DAWG_TEST_SERVER_URL = serverUrl;

  app = await electron.launch({
    executablePath: executable,
    args: [],
    cwd: root,
    env,
    timeout: 30_000,
  });
  const record = (chunk: Buffer) => {
    appOutput += chunk.toString();
    process.stdout.write(`[app] ${chunk}`);
  };
  app.process().stdout?.on("data", record);
  app.process().stderr?.on("data", record);
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, project);
});

test.afterAll(async () => {
  // A test that failed may have left a job set, and quitting would ask about it.
  await app
    ?.evaluate(() =>
      (globalThis as unknown as { __dawgAway?: { letQuit(): void } }).__dawgAway?.letQuit(),
    )
    .catch(() => {});
  await app?.close();
  // Also when a test failed before the real-home check: a run leaves the person's home as it was.
  await forgetPreferencesThisRunMade();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
  if (pageErrors.length > 0) console.log(`Errors in the page:\n${pageErrors.join("\n")}`);
});

const transcript = () => page.getByRole("log", { name: "Transcript" });
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const dock = () => page.getByRole("complementary", { name: "Side panes" });

// Dawgs (milestone 20). ---------------------------------------------------------------------------

const main = () => page.getByRole("main");
const roster = () => page.getByRole("navigation", { name: "Dawgs" });
const dawgRow = (name: string) => roster().getByRole("button", { name: new RegExp(`^${name}, `) });
const dawgsFolder = () => path.join(env.DAWG_HOME as string, "dawgs");

/** A dawg's folder, found by its name in its record. */
async function dawgFolder(name: string): Promise<string> {
  for (const id of await readdir(dawgsFolder())) {
    if (!id.startsWith("d-")) continue;
    const record = JSON.parse(
      await readFile(path.join(dawgsFolder(), id, "dawg.json"), "utf8"),
    ) as { name?: string };
    if (record.name === name) return path.join(dawgsFolder(), id);
  }
  throw new Error(`No folder for ${name}`);
}

async function makeDawg(name: string): Promise<void> {
  await page.getByRole("button", { name: `Make ${name}` }).click();
  await expect(main().getByRole("heading", { name: `${name} is ready` })).toBeVisible();
  await expect(dawgRow(name)).toBeVisible();
}

async function say(to: string, words: string): Promise<void> {
  const field = page.getByRole("textbox", { name: `Message to ${to}` });
  await field.fill(words);
  await field.press("Enter");
}

test("the packaged app opens its window on the real engine", async () => {
  expect(await app?.evaluate(({ app: electronApp }) => electronApp.isPackaged)).toBe(true);
  const engine = await page.evaluate(
    () =>
      (window as Window & { dawgPreload?: { platform: { engine: string } } }).dawgPreload?.platform
        .engine,
  );
  expect(engine).toBe("real");
  // Main and the app's paths point into the bundle and the temporary data folder.
  const paths = await app?.evaluate(({ app: electronApp }) => ({
    resources: process.resourcesPath,
    appPath: electronApp.getAppPath(),
    userData: electronApp.getPath("userData"),
  }));
  expect(paths?.resources).toBe(await realpath(resources));
  expect(paths?.appPath).toBe(path.join(await realpath(resources), "app.asar"));
  expect(paths?.userData.startsWith(root)).toBe(true);
});

test("the agent searches with the bundled ripgrep and runs a command in the sandbox", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(composer()).toBeVisible();
  await composer().fill("Find the marker, then try writing outside the project.");
  await composer().press("Enter");
  await expect(transcript().getByText(ANSWER)).toBeVisible({ timeout: 45_000 });

  // Grep ran: the engine host found rg inside the bundle (PATH has none).
  expect(appOutput).not.toContain("No ripgrep at");
  const search = transcript().getByRole("button", { name: /^Searched/ });
  await expect(search).toBeVisible();
  if ((await search.getAttribute("aria-expanded")) !== "true") await search.click();
  await expect(transcript()).toContainText(MARKER);
  await expect(transcript()).not.toContainText("ripgrep (rg) is not available");

  // The sandbox runtime refused the write from inside the packaged engine host.
  await expect(
    transcript().getByRole("button", { name: /sandbox blocked 1 action/ }),
  ).toBeVisible();
  expect(existsSync(path.join(outside, "escaped.txt"))).toBe(false);
});

test("a rewind puts the turn's files back, through the restore's helper", async () => {
  // Round 8: the engine host (a utilityProcess) runs the restore's helper as Electron run as
  // Node; if that failed in the packaged, hardened app, every rewind would.
  const readme = path.join(project, "README.md");
  const made = path.join(project, "src", "made.ts");
  await composer().fill(EDIT_PROMPT);
  await composer().press("Enter");
  await expect(transcript().getByText(EDITED)).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole("button", { name: /^Stop/ })).toHaveCount(0);
  expect(await readFile(readme, "utf8")).toBe("# Edited in the packaged app\n");
  expect(await readFile(made, "utf8")).toBe("export {};\n");

  await composer().focus();
  await composer().press("Escape");
  await composer().press("Escape");
  const dialog = page.getByRole("dialog", { name: "Rewind" });
  await expect(dialog).toBeVisible();
  // Newest first: the checkpoint just before the edit turn's message.
  const list = dialog.getByRole("listbox", { name: "Your messages, newest first" });
  await expect(list).toBeFocused();
  await expect(list.getByRole("option").first()).toContainText(EDIT_PROMPT);
  await expect(list.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: /Restore files$/ }).click();
  // A failed restore keeps the dialog open with its sentence; a done one closes it.
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => readFile(readme, "utf8")).toBe(README);
  expect(existsSync(made)).toBe(false);
  expect(appOutput).not.toContain("The process that puts files back failed");
});

test("a terminal spawns through the bundled node-pty", async () => {
  await page
    .getByRole("navigation", { name: "Side panes" })
    .getByRole("button", { name: /^Terminal/ })
    .click();
  await expect(dock().getByRole("tab", { name: /^Terminal/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await dock().getByRole("button", { name: "New terminal" }).click();
  const screen = dock().locator(".xterm-rows");
  await expect(screen).toBeVisible();
  await dock().locator(".xterm").first().click();
  await page.keyboard.type("echo packaged-pty-$((40 + 2))");
  await page.keyboard.press("Enter");
  await expect(screen).toContainText("packaged-pty-42", { timeout: 15_000 });
});

test("ripgrep and llama-server run from the bundle, llama-server as main starts it", async () => {
  const arch = await bundledArch();
  expect(await app?.evaluate(() => process.arch)).toBe(arch);

  const rg = path.join(resources, "bin", `darwin-${arch}`, "rg");
  await access(rg, constants.X_OK);
  expect(execFileSync(rg, ["--version"], { encoding: "utf8", env })).toMatch(/^ripgrep \d+\.\d+/);

  // As the model manager does: Electron runs the watchdog as Node, from inside app.asar, and the
  // watchdog runs llama-server, which loads its libraries from beside it.
  const llamaServer = path.join(resources, "runtime", arch, "llama-server");
  const watchdog = path.join(resources, "app.asar", "out", "main", "watchdog.js");
  const run = spawnSync(executable, [watchdog, "--", llamaServer, "--version"], {
    encoding: "utf8",
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: 30_000,
  });
  const both = `${run.stdout}${run.stderr}`;
  expect(run.status, both).toBe(0);
  expect(both).toMatch(/version: \d+/);
  expect(both).toContain(arch === "arm64" ? "arm64" : "x86_64");
});

test("the app menu opens the third-party notices, as a read-only copy", async () => {
  await app?.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as { openedForTest?: string[] }).openedForTest = opened;
    shell.openPath = (file: string) => {
      opened.push(file);
      return Promise.resolve("");
    };
  });
  await app?.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById("app.thirdPartyNotices")?.click();
  });
  await expect
    .poll(() => app?.evaluate(() => (globalThis as { openedForTest?: string[] }).openedForTest))
    .toHaveLength(1);
  const [copy] =
    (await app?.evaluate(() => (globalThis as { openedForTest?: string[] }).openedForTest)) ?? [];
  expect(copy).toBeDefined();
  // In the app's temporary folder, not inside the bundle.
  expect((await realpath(copy as string)).startsWith(root)).toBe(true);
  await expect(access(copy as string, constants.W_OK)).rejects.toThrow();
  const text = await readFile(copy as string, "utf8");
  expect(text).toBe(await readFile(path.join(resources, "THIRD-PARTY-NOTICES.txt"), "utf8"));
  for (const section of ["llama.cpp", "ripgrep", "node-pty", "Electron", "Chromium"]) {
    expect(text).toContain(section);
  }
});

test("Dawgs: two are made in the tab, and one hands work to the other", async () => {
  // A notification would be macOS's own: recorded in place of shown.
  await app?.evaluate(({ Notification }) => {
    const shown: string[] = [];
    (globalThis as { noticesForTest?: string[] }).noticesForTest = shown;
    Notification.prototype.show = function (this: Notification & { title: string }) {
      shown.push(this.title);
    };
  });
  await page.getByRole("button", { name: /^Dawgs/ }).click();
  await expect(main().getByRole("heading", { name: "Who do you need first?" })).toBeVisible();
  await main().getByRole("button", { name: /^Lead/ }).first().click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Rex");
  await makeDawg("Rex");
  await roster().getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /^New dawg/ }).click();
  await page.getByRole("radio", { name: "Researcher" }).click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Scout");
  await makeDawg("Scout");

  await dawgRow("Rex").click();
  await say("Rex", HAND_OVER);
  const card = main().getByRole("region", {
    name: "Permission needed: Let Rex (@rex) hand work to Scout (@scout)?",
  });
  await expect(card).toBeVisible({ timeout: 45_000 });
  await card.getByRole("button", { name: /Allow once/ }).click();
  const row = transcript().getByRole("article", { name: /^Scout: / });
  await expect(row.getByText(SCOUT_ANSWER)).toBeVisible({ timeout: 45_000 });
  await expect(transcript().getByText(REX_ANSWER)).toBeVisible({ timeout: 45_000 });
  // Scout's file tool wrote in Scout's own folder: through its sandbox, from inside the bundle.
  expect(await readFile(path.join(await dawgFolder("Scout"), "home", "changes.md"), "utf8")).toBe(
    "Tips. Currencies. Refunds.\n",
  );
  expect(await readdir(path.join(await dawgFolder("Rex"), "home"))).not.toContain("changes.md");
});

test("Dawgs: both talk in a group chat, and the lead brings it together", async () => {
  await roster().getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: /^New group chat/ }).click();
  const form = page.getByRole("form", { name: "New group chat" });
  await form.getByRole("textbox", { name: "Name" }).fill("Release 0.9");
  const who = form.getByRole("group", { name: "Who is in it" });
  for (const name of ["Rex", "Scout"]) {
    await who.getByRole("button", { name: new RegExp(`^${name}`) }).click();
  }
  await form.getByRole("button", { name: "Start Release 0.9" }).click();
  await expect(main().getByRole("heading", { name: "Release 0.9 is ready" })).toBeVisible();
  await say("Release 0.9", GROUP_ASK);
  const said = (name: string) => transcript().getByRole("article", { name: `${name} said` });
  await expect(said("Scout")).toContainText(GROUP_SCOUT, { timeout: 45_000 });
  await expect(said("Rex").last()).toContainText(GROUP_CLOSE, { timeout: 45_000 });
  await expect(said("Rex")).toHaveCount(2);
});

test("Dawgs: a job the person approves is run now, and its report is in Activity", async () => {
  // The run waits for half a minute of quiet after the chat's turn: the person's work comes first.
  test.setTimeout(180_000);
  await dawgRow("Rex").click();
  await say("Rex", JOB_ASK);
  const card = main().getByRole("region", {
    name: "Permission needed: Rex wants to run this every Monday at 09:00",
  });
  await expect(card).toBeVisible({ timeout: 45_000 });
  await expect(card.getByRole("region", { name: "The prompt each run is given" })).toContainText(
    JOB_PROMPT,
  );
  await card.getByRole("button", { name: /^Make the job/ }).click();
  await expect(transcript().getByText(JOB_MADE)).toBeVisible({ timeout: 45_000 });
  await main().getByRole("button", { name: "Open Jobs" }).click();
  const job = main().getByRole("article", { name: "Weekly check" });
  // Nothing is in front, as far as the window can tell: a run's end is then a notification.
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  await app?.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getFocusedWindow = () => null;
  });
  await job.getByRole("button", { name: "Run now" }).click();
  const open = job.getByRole("button", { name: "Open the report" });
  await expect(open).toBeVisible({ timeout: 120_000 });
  await open.click();
  await expect(main().getByRole("region", { name: "Report: Finished" })).toContainText(JOB_ANSWER);
  await expect(main()).toContainText("From the job Weekly check, every Monday at 09:00");
  // One notification for it, which names the dawg and the job, and nothing the model wrote.
  await expect
    .poll(() => app?.evaluate(() => (globalThis as { noticesForTest?: string[] }).noticesForTest))
    .toContain("Rex finished: Weekly check");
  const notices = await app?.evaluate(
    () => (globalThis as { noticesForTest?: string[] }).noticesForTest,
  );
  expect(notices?.filter((title) => title.includes("Weekly check"))).toHaveLength(1);
  expect(notices?.join("\n")).not.toContain(JOB_ANSWER);
});

test("quitting asks about the job, and leaves nothing running", async () => {
  if (!app) throw new Error("The app is not running");
  const before = processesOf(app.process().pid as number, env.DAWG_HOME as string);
  // Main, the engine host and the page at least.
  expect(before.length).toBeGreaterThan(2);
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  const asked = page.getByRole("alertdialog", { name: "Quit Dawg Code?" });
  await expect(asked).toContainText(
    "No job runs until you open Dawg Code again: one is set, for Rex.",
    { timeout: 30_000 },
  );
  const closed = app.waitForEvent("close");
  // The window may be gone before the click is answered.
  await asked
    .getByRole("button", { name: "Quit" })
    .click()
    .catch(() => {});
  await closed;
  app = null;
  try {
    await expect
      .poll(() => leftOver(before, env.DAWG_HOME as string), { timeout: 20_000 })
      .toEqual([]);
  } finally {
    // When something is left, the test says so, and still leaves nothing on the Mac.
    endLeftOver(before);
  }
  // The one that runs the dawgs' work let go of its lock.
  expect(existsSync(path.join(dawgsFolder(), "host.lock"))).toBe(false);
});

test("nothing is left in the person's real home", async () => {
  await app?.close();
  app = null;
  if (realHomeBefore.get(preferencesFile()) === "absent") {
    // This run made the app's preferences (see preferencesFile): they may hold macOS's and
    // Electron's own settings, none of dawg's. Then they go again. Soft, so that a failing run
    // also shows anything else it left.
    expect.soft(preferenceNames().filter((name) => !SYSTEM_PREFERENCE.test(name))).toEqual([]);
    await forgetPreferencesThisRunMade();
  }
  const after = await snapshotRealHome();
  const changed = [...after].filter(([file, state]) => realHomeBefore.get(file) !== state);
  expect(changed).toEqual([]);
});
