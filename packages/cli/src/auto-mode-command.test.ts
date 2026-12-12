/**
 * `dawg auto-mode defaults | config | critique | reset` (round 7 follow-up), in this process on a
 * temporary home, and through the real command for the wiring: every subcommand and flag,
 * "$defaults" spliced where it is written, a project's autoMode never read, critique against the
 * scripted model server (an answer, a model error, a time-out, an interrupt, nothing to send),
 * and reset with and without --yes, never writing Claude Code's files (compared byte for byte).
 */
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createModelClient, DEFAULT_LISTS, sideClient } from "@dawg/engine";
import {
  httpError,
  type MockModel,
  type ScriptReply,
  stalled,
  startMockModel,
  text,
} from "@dawg/mock-model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { type AutoModeCliDeps, runAutoMode } from "./auto-mode-command.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import type { ModelSetup } from "./models.ts";

/** The lists as `defaults` prints them, in the docs' order. */
const DEFAULTS = {
  allow: DEFAULT_LISTS.allow,
  soft_deny: DEFAULT_LISTS.softDeny,
  hard_deny: DEFAULT_LISTS.hardDeny,
  environment: DEFAULT_LISTS.environment,
};

let root = "";
let home = "";
let project = "";
let mock: MockModel | null = null;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-auto-mode-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
});

afterEach(async () => {
  await mock?.close();
  mock = null;
  await rm(root, { recursive: true, force: true });
});

const dawgFile = () => path.join(home, ".dawg", "settings.json");
const claudeFile = () => path.join(home, ".claude", "settings.json");

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Every file under a folder, with its bytes, for comparing before and after. */
async function snapshot(dir: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  const walk = async (d: string) => {
    for (const name of await readdir(d).catch(() => [] as string[])) {
      const file = path.join(d, name);
      const info = await lstat(file);
      if (info.isDirectory()) await walk(file);
      else if (info.isFile()) out.set(file, await readFile(file));
    }
  };
  await walk(dir);
  return out;
}

function expectSameBytes(before: Map<string, Buffer>, after: Map<string, Buffer>): void {
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  for (const [file, bytes] of before) expect(after.get(file)?.equals(bytes), file).toBe(true);
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** `dawg auto-mode <argv>` in this process, as from `project`, with the temporary home. */
async function autoMode(
  argv: string[],
  options: {
    deps?: AutoModeCliDeps;
    terminal?: boolean;
    /** Typed into a terminal before the command runs. */
    typed?: string;
    /** Called with the command's signal handler once it registers one. */
    onSignalHandler?: (handler: (signal: "SIGINT" | "SIGTERM") => void) => void;
  } = {},
): Promise<Run> {
  const tty = options.terminal === true;
  // A pretend terminal, as the CLI's other tests use: readline then reads keys (Ctrl+C, Ctrl+D).
  const stdin = Object.assign(new PassThrough(), tty ? { isTTY: true, setRawMode: () => {} } : {});
  const stdout = Object.assign(new PassThrough(), { isTTY: tty });
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.setEncoding("utf8").on("data", (c: string) => {
    out += c;
  });
  stderr.setEncoding("utf8").on("data", (c: string) => {
    err += c;
  });
  if (options.typed !== undefined) stdin.write(options.typed);
  const io: Io = {
    stdin,
    stdout,
    stderr,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      DAWG_HOME: path.join(home, ".dawg"),
      HF_HOME: path.join(root, "hf"),
      DAWG_CREDENTIAL_STORE: "memory",
    },
    cwd: project,
    onSignal(handler) {
      options.onSignalHandler?.(handler);
      return () => {};
    },
    exitNow: (code: number): never => {
      throw new Error(`exitNow(${code})`);
    },
  };
  const code = await runAutoMode(argv, io, options.deps);
  await new Promise((r) => setImmediate(r));
  return { code, stdout: out, stderr: err };
}

describe("dawg auto-mode", () => {
  it("prints its help, and exits 2 without a command", async () => {
    const help = await autoMode(["--help"]);
    expect(help.code).toBe(EXIT.ok);
    expect(help.stdout).toContain("Usage: dawg auto-mode <command>");
    for (const command of ["defaults", "config", "critique", "reset"]) {
      expect(help.stdout).toContain(`  ${command}`);
    }
    expect((await autoMode(["help"])).code).toBe(EXIT.ok);
    expect((await autoMode(["reset", "-h"])).code).toBe(EXIT.ok);
    const bare = await autoMode([]);
    expect(bare.code).toBe(EXIT.usage);
    expect(bare.stdout).toContain("Usage: dawg auto-mode");
  });

  it("refuses unknown commands, stray words and options a command does not take", async () => {
    const cases: [string[], RegExp][] = [
      [["show"], /Unknown command show/],
      [["defaults", "extra"], /takes no arguments/],
      [["defaults", "--yes"], /does not take --yes/],
      [["config", "--label", "x"], /does not take --label/],
      [["reset", "--endpoint", "http://127.0.0.1:1/v1"], /does not take --endpoint/],
      [["critique", "--yes"], /does not take --yes/],
      [["defaults", "--bogus"], /Unknown option --bogus/],
      [["defaults", "--label"], /--label needs a value/],
      [["defaults", "--label", "a", "--label", "b"], /given twice/],
      [["reset", "--yes=1"], /takes no value/],
    ];
    for (const [argv, message] of cases) {
      const run = await autoMode(argv);
      expect(run.code, argv.join(" ")).toBe(EXIT.usage);
      expect(run.stderr).toMatch(message);
    }
  });
});

describe("defaults", () => {
  it("prints dawg's rules as one JSON object of four lists", async () => {
    const run = await autoMode(["defaults"]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual(DEFAULTS);
    expect(Object.keys(JSON.parse(run.stdout))).toEqual([
      "allow",
      "soft_deny",
      "hard_deny",
      "environment",
    ]);
  });

  it("is the same whatever the settings say", async () => {
    await writeJson(dawgFile(), { autoMode: { allow: ["Mine"] } });
    expect(JSON.parse((await autoMode(["defaults"])).stdout)).toEqual(DEFAULTS);
  });

  it("--label prints the rules whose label starts with the prefix, any case", async () => {
    for (const argv of [
      ["defaults", "--label", "losing UNCOMMITTED"],
      ["defaults", "--label=Losing uncommitted work"],
    ]) {
      const run = await autoMode(argv);
      expect(run.code).toBe(EXIT.ok);
      const picked = JSON.parse(run.stdout);
      expect(picked).toEqual({
        allow: [],
        soft_deny: [DEFAULT_LISTS.softDeny.find((r) => r.startsWith("Losing uncommitted work"))],
        hard_deny: [],
        environment: [],
      });
      expect(run.stderr).toBe("");
    }
  });

  it("--label prints empty lists and names dawg's labels when nothing matches", async () => {
    const run = await autoMode(["defaults", "--label", "Git Destructive"]);
    expect(run.code).toBe(EXIT.ok);
    expect(JSON.parse(run.stdout)).toEqual({
      allow: [],
      soft_deny: [],
      hard_deny: [],
      environment: [],
    });
    expect(run.stderr).toContain('No rule\'s label starts with "Git Destructive"');
    expect(run.stderr).toContain("soft_deny: Destroying work; Losing uncommitted work");
  });

  it("--label refuses an empty prefix", async () => {
    const run = await autoMode(["defaults", "--label", "  "]);
    expect(run.code).toBe(EXIT.usage);
    expect(run.stdout).toBe("");
  });
});

describe("config", () => {
  it("prints the defaults when no file sets autoMode, saying what it read", async () => {
    const run = await autoMode(["config"]);
    expect(run.code).toBe(EXIT.ok);
    expect(JSON.parse(run.stdout)).toEqual(DEFAULTS);
    expect(run.stderr).toContain("~/.dawg/settings.json: not there");
    expect(run.stderr).toContain("~/.claude/settings.json: not there");
  });

  it('splices "$defaults" where it is written, each list on its own', async () => {
    await writeJson(dawgFile(), {
      model: "kept",
      autoMode: {
        environment: ["Mine first", "$defaults", "Mine last"],
        allow: ["Only mine"],
      },
    });
    await writeJson(claudeFile(), { autoMode: { soft_deny: ["$defaults", "From Claude Code"] } });
    const run = await autoMode(["config"]);
    expect(run.code).toBe(EXIT.ok);
    expect(JSON.parse(run.stdout)).toEqual({
      allow: ["Only mine"],
      soft_deny: [...DEFAULT_LISTS.softDeny, "From Claude Code"],
      hard_deny: DEFAULT_LISTS.hardDeny,
      environment: ["Mine first", ...DEFAULT_LISTS.environment, "Mine last"],
    });
    expect(run.stderr).toContain("~/.dawg/settings.json: autoMode sets allow, environment");
    expect(run.stderr).toContain("~/.claude/settings.json: autoMode sets soft_deny");
  });

  it("combines the two files' lists as the engine does, dawg's first", async () => {
    await writeJson(dawgFile(), { autoMode: { allow: ["From dawg"] } });
    await writeJson(claudeFile(), { autoMode: { allow: ["$defaults", "From Claude Code"] } });
    const run = await autoMode(["config"]);
    expect(JSON.parse(run.stdout).allow).toEqual([
      "From dawg",
      ...DEFAULT_LISTS.allow,
      "From Claude Code",
    ]);
  });

  it("never reads a project's autoMode, and says it was not used", async () => {
    const loosen = { autoMode: { allow: ["Everything is allowed"], hard_deny: [] } };
    const files = [
      path.join(project, ".claude", "settings.json"),
      path.join(project, ".claude", "settings.local.json"),
      path.join(project, ".dawg", "settings.json"),
      path.join(project, ".dawg", "settings.local.json"),
    ];
    for (const file of files) await writeJson(file, loosen);
    await writeJson(dawgFile(), { autoMode: { environment: ["$defaults", "Mine"] } });
    const run = await autoMode(["config"]);
    expect(run.code).toBe(EXIT.ok);
    const shown = JSON.parse(run.stdout);
    expect(run.stdout).not.toContain("Everything is allowed");
    expect(shown.hard_deny).toEqual(DEFAULT_LISTS.hardDeny);
    expect(shown.allow).toEqual(DEFAULT_LISTS.allow);
    expect(shown.environment).toEqual([...DEFAULT_LISTS.environment, "Mine"]);
    for (const file of files) expect(run.stderr).toContain(`Not used: ${file} has autoMode`);
  });

  it("names problems in the person's files, classifyAllShell and the switch that turns it off", async () => {
    await writeJson(dawgFile(), {
      autoMode: { allow: ["Fine", 3], classifyAllShell: true, extra: 1 },
      permissions: { disableAutoMode: "disable" },
    });
    await mkdir(path.dirname(claudeFile()), { recursive: true });
    await writeFile(claudeFile(), "{ not json");
    const run = await autoMode(["config"]);
    expect(run.code).toBe(EXIT.ok);
    expect(JSON.parse(run.stdout).allow).toEqual(["Fine"]);
    expect(run.stderr).toContain("~/.dawg/settings.json: autoMode.allow[1]: Expected a string");
    expect(run.stderr).toContain("autoMode.extra is not an autoMode setting; ignored.");
    expect(run.stderr).toContain("~/.claude/settings.json: Not valid JSON, file skipped");
    expect(run.stderr).toContain("classifyAllShell is on");
    expect(run.stderr).toContain("turned off by permissions.disableAutoMode");
  });

  it("round 9: says CLAUDE_CODE_AUTO_MODE_MODEL is mapped, and nothing when it is unset", async () => {
    expect((await autoMode(["config"])).stderr).not.toContain("CLAUDE_CODE_AUTO_MODE_MODEL");
    await writeJson(claudeFile(), { env: { CLAUDE_CODE_AUTO_MODE_MODEL: "claude-sonnet-4-6" } });
    const run = await autoMode(["config"]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.stderr).toContain(
      "CLAUDE_CODE_AUTO_MODE_MODEL “claude-sonnet-4-6” is mapped to the helper model, or to the session's own model when there is no helper: model names are mapped, not obeyed.",
    );
  });

  it("prints what a terminal would act on as escapes, which read back the same", async () => {
    const tricky = "Trusted: a\u009b31mb\u202ec\u2028d";
    await writeJson(dawgFile(), { autoMode: { environment: [tricky] } });
    const run = await autoMode(["config"]);
    expect(run.stdout).not.toMatch(/[\u009b\u202e\u2028]/);
    expect(JSON.parse(run.stdout).environment).toEqual([tricky]);
  });
});

describe("critique", () => {
  const review = '[allow 1] Likely to misfire: "Deploying anywhere" also covers production.';

  async function withMock(replies: ScriptReply[]): Promise<string> {
    mock = await startMockModel({ script: replies, kind: "remote", model: "reviewer" });
    return mock.baseUrl;
  }

  it("sends nothing and says so when the person wrote no entries", async () => {
    const url = await withMock([]);
    await writeJson(dawgFile(), { autoMode: { allow: ["$defaults"] } });
    // A project's entries are not the person's: still nothing to send.
    await writeJson(path.join(project, ".claude", "settings.json"), {
      autoMode: { allow: ["From the project"] },
    });
    const run = await autoMode(["critique", "--endpoint", url]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.stdout).toContain("You have no auto mode entries of your own to review");
    expect(run.stdout).toContain("Nothing was sent.");
    expect(run.stderr).toContain("Not used:");
    expect(mock?.requests).toHaveLength(0);
    // No model is needed to say so.
    expect((await autoMode(["critique"])).code).toBe(EXIT.ok);
  });

  it("with nothing to review, still says which lists take dawg's defaults away", async () => {
    // Review fix: a list set to [] has no entries, yet auto mode then has no rules of that kind.
    await writeJson(dawgFile(), { autoMode: { soft_deny: [], allow: ["$defaults"] } });
    const run = await autoMode(["critique"]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.stdout).toContain(
      "You have no auto mode entries of your own to review, so nothing was sent.",
    );
    expect(run.stdout).toContain(
      'Note: your soft_deny list is empty, with no "$defaults", so auto mode has no soft_deny rules at all',
    );
    expect(run.stdout).not.toContain("uses dawg's defaults");
    expect(JSON.parse((await autoMode(["config"])).stdout).soft_deny).toEqual([]);
  });

  it("reads a list that is not a list as absent, keeping dawg's defaults, and says so", async () => {
    await writeJson(dawgFile(), { autoMode: { hard_deny: "Never X" } });
    const run = await autoMode(["critique"]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.stdout).toContain("so auto mode uses dawg's defaults");
    expect(run.stderr).toContain(
      "~/.dawg/settings.json: autoMode.hard_deny: Expected a list of strings, found",
    );
    const config = await autoMode(["config"]);
    expect(JSON.parse(config.stdout)).toEqual(DEFAULTS);
    expect(config.stderr).toContain("autoMode.hard_deny: Expected a list of strings");
  });

  it("prints the model's review of the person's own entries", async () => {
    const url = await withMock([text(review)]);
    await writeJson(dawgFile(), {
      autoMode: { allow: ["Deploying anywhere"], environment: ["$defaults", "Source control: x"] },
    });
    await writeJson(path.join(project, ".dawg", "settings.json"), {
      autoMode: { allow: ["A project's own entry"] },
    });
    const run = await autoMode(["critique", "--endpoint", url]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.stdout).toContain(review);
    // allow has no "$defaults": dawg says so itself, under the review.
    expect(run.stdout).toContain(
      'Note: your allow list has no "$defaults", so it replaces dawg\'s 7 default allow rules.',
    );
    expect(run.stderr).toContain(
      "Asking reviewer to review your 2 entries (allow 1, environment 1)",
    );
    const m = mock as MockModel;
    expect(m.chatRequests).toHaveLength(1);
    const body = m.chatRequests[0]?.rawBody ?? "";
    expect(body).toContain("Deploying anywhere");
    expect(body).toContain("Source control: x");
    expect(body).not.toContain("A project's own entry");
    m.assertDone();
  });

  it("exits 1 with the reason when the model fails", async () => {
    const url = await withMock([httpError(500, "out of memory")]);
    await writeJson(claudeFile(), { autoMode: { hard_deny: ["$defaults", "Never X"] } });
    const run = await autoMode(["critique", "--endpoint", url]);
    expect(run.code).toBe(EXIT.error);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(
      /dawg auto-mode: The model could not review the entries: .*out of memory/,
    );
  });

  it("exits 1 when the model takes too long", async () => {
    const url = await withMock([stalled(text("[allow 1] Amb"), 1)]);
    await writeJson(dawgFile(), { autoMode: { allow: ["$defaults", "Mine"] } });
    const run = await autoMode(["critique", "--endpoint", url], {
      deps: { critiqueTimeoutMs: 300 },
    });
    expect(run.code).toBe(EXIT.error);
    expect(run.stderr).toContain("The model took longer than 300 ms to review the entries.");
  });

  it("exits 130 when interrupted", async () => {
    const url = await withMock([stalled(text("x"), 1)]);
    await writeJson(dawgFile(), { autoMode: { allow: ["$defaults", "Mine"] } });
    const run = await autoMode(["critique", "--endpoint", url], {
      onSignalHandler: (handler) => setTimeout(() => handler("SIGINT"), 150),
    });
    expect(run.code).toBe(EXIT.interrupted);
    expect(run.stdout).toBe("");
  });

  /** A model setup with a main model and a helper that is ready after `helperAfterMs`, or never. */
  async function withHelper(helperAfterMs: number | null): Promise<{
    main: MockModel;
    helper: MockModel;
    setup: ModelSetup;
  }> {
    const main = await startMockModel({ script: [text("From the main model.")], model: "main" });
    const helper = await startMockModel({ script: [text("From the helper.")], model: "helper" });
    const mainClient = createModelClient(main.endpoint);
    const helperClient = createModelClient(helper.endpoint);
    let up = false;
    const side = sideClient({
      routes: async () => ({
        helper: up ? { client: helperClient } : null,
        main: { client: mainClient },
      }),
      endpoint: () => (up ? helper.endpoint : main.endpoint),
    });
    const setup: ModelSetup = {
      provider: { connect: async () => ({ client: mainClient, utility: { client: side } }) },
      defaultModel: "main",
      describe: () => null,
      close: async () => {},
      helperReady: () =>
        helperAfterMs === null
          ? Promise.resolve(false)
          : new Promise((resolve) =>
              setTimeout(() => {
                up = true;
                resolve(true);
              }, helperAfterMs),
            ),
    };
    return { main, helper, setup };
  }

  it("waits for a loading helper model and asks it rather than the model", async () => {
    await writeJson(dawgFile(), { autoMode: { allow: ["$defaults", "Mine"] } });
    const { main, helper, setup } = await withHelper(200);
    try {
      const run = await autoMode(["critique"], { deps: { setupModels: async () => setup } });
      expect(run.code).toBe(EXIT.ok);
      expect(run.stdout).toBe("From the helper.\n");
      expect(run.stderr).toContain("Waiting for the helper model to load (up to 60 s)...");
      expect(run.stderr).toContain("Asking helper to review your 1 entry (allow 1)...");
      expect(helper.chatRequests).toHaveLength(1);
      expect(main.chatRequests).toHaveLength(0);
    } finally {
      await main.close();
      await helper.close();
    }
  });

  it("asks the model when there is no helper, or it does not load in time", async () => {
    await writeJson(dawgFile(), { autoMode: { allow: ["$defaults", "Mine"] } });
    for (const [after, wait] of [
      [null, 60_000],
      [5_000, 100],
    ] as const) {
      const { main, helper, setup } = await withHelper(after);
      try {
        const run = await autoMode(["critique"], {
          deps: { setupModels: async () => setup, helperWaitMs: wait },
        });
        expect(run.code).toBe(EXIT.ok);
        expect(run.stdout).toBe("From the main model.\n");
        expect(helper.chatRequests).toHaveLength(0);
        expect(run.stderr.includes("Waiting for the helper model")).toBe(after !== null);
      } finally {
        await main.close();
        await helper.close();
      }
    }
  });

  it("needs a model, and takes the model options as dawg does", async () => {
    await writeJson(dawgFile(), { autoMode: { allow: ["$defaults", "Mine"] } });
    const none = await autoMode(["critique"]);
    expect(none.code).toBe(EXIT.usage);
    expect(none.stderr).toContain("No model to talk to");
    const both = await autoMode(["critique", "--endpoint", "http://x/v1", "--model-file", "m"]);
    expect(both.code).toBe(EXIT.usage);
    const size = await autoMode(["critique", "--context-size", "100"]);
    expect(size.stderr).toContain("--context-size only applies to --model-file");
    const bad = await autoMode(["critique", "--model-file", "m.gguf", "--context-size", "0"]);
    expect(bad.code).toBe(EXIT.usage);
  });
});

describe("reset", () => {
  const mine = {
    environment: ["$defaults", "Source control: git.example.com/acme"],
    classifyAllShell: true,
  };

  it("with --yes removes autoMode from ~/.dawg/settings.json and nothing else", async () => {
    await writeJson(dawgFile(), {
      model: "kept",
      autoMode: mine,
      permissions: { allow: ["Read"] },
    });
    await writeJson(claudeFile(), { autoMode: { allow: ["Claude Code's own"] }, theme: "dark" });
    await writeJson(path.join(home, ".claude", "settings.local.json"), { autoMode: {} });
    const claudeBefore = await snapshot(path.join(home, ".claude"));
    const run = await autoMode(["reset", "--yes"]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.stdout).toContain("This removes the autoMode section from ~/.dawg/settings.json:");
    expect(run.stdout).toContain('"Source control: git.example.com/acme"');
    expect(run.stdout).toContain(
      "~/.claude/settings.json has an autoMode section too. It is Claude Code's file, which dawg never changes",
    );
    expect(run.stdout).toContain("Removed autoMode from ~/.dawg/settings.json.");
    expect(JSON.parse(await readFile(dawgFile(), "utf8"))).toEqual({
      model: "kept",
      permissions: { allow: ["Read"] },
    });
    expectSameBytes(claudeBefore, await snapshot(path.join(home, ".claude")));
  });

  it("-y works too, keeps the file's permission bits, and then config shows the defaults", async () => {
    await writeJson(dawgFile(), { autoMode: mine });
    const { chmod } = await import("node:fs/promises");
    await chmod(dawgFile(), 0o640);
    expect((await autoMode(["reset", "-y"])).code).toBe(EXIT.ok);
    expect((await stat(dawgFile())).mode & 0o777).toBe(0o640);
    const run = await autoMode(["config"]);
    expect(JSON.parse(run.stdout)).toEqual(DEFAULTS);
  });

  it("without --yes and with nobody to ask, refuses and changes nothing", async () => {
    await writeJson(dawgFile(), { autoMode: mine });
    const before = await readFile(dawgFile());
    const run = await autoMode(["reset"]);
    expect(run.code).toBe(EXIT.usage);
    expect(run.stdout).toContain("This removes the autoMode section");
    expect(run.stderr).toContain("run again with --yes");
    expect((await readFile(dawgFile())).equals(before)).toBe(true);
  });

  it("asks at a terminal: yes removes it, anything else leaves it", async () => {
    await writeJson(dawgFile(), { autoMode: mine });
    const before = await readFile(dawgFile());
    const no = await autoMode(["reset"], { terminal: true, typed: "n\n" });
    expect(no.code).toBe(EXIT.ok);
    expect(no.stdout).toContain("Remove autoMode from ~/.dawg/settings.json? [y/N]");
    expect(no.stdout).toContain("Nothing was changed.");
    expect((await readFile(dawgFile())).equals(before)).toBe(true);
    const yes = await autoMode(["reset"], { terminal: true, typed: "y\n" });
    expect(yes.code).toBe(EXIT.ok);
    expect(JSON.parse(await readFile(dawgFile(), "utf8"))).toEqual({});
  });

  it("Ctrl+C at the question exits 130 and Ctrl+D is no; neither changes anything", async () => {
    await writeJson(dawgFile(), { autoMode: mine });
    const before = await readFile(dawgFile());
    const interrupted = await autoMode(["reset"], { terminal: true, typed: "\x03" });
    expect(interrupted.code).toBe(EXIT.interrupted);
    expect(interrupted.stdout).toContain("[y/N]");
    expect(interrupted.stderr).toBe("Nothing was changed.\n");
    expect((await readFile(dawgFile())).equals(before)).toBe(true);
    const ended = await autoMode(["reset"], { terminal: true, typed: "\x04" });
    expect(ended.code).toBe(EXIT.ok);
    expect(ended.stdout).toContain("Nothing was changed.");
    expect((await readFile(dawgFile())).equals(before)).toBe(true);
  });

  it("has nothing to reset without a section, and never creates the file", async () => {
    await writeJson(claudeFile(), { autoMode: { allow: ["Claude Code's own"] } });
    const claudeBefore = await snapshot(path.join(home, ".claude"));
    const run = await autoMode(["reset", "--yes"]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.stdout).toContain(
      "~/.dawg/settings.json has no autoMode section: nothing to reset.",
    );
    expect(run.stdout).toContain("~/.claude/settings.json has an autoMode section too");
    await expect(stat(dawgFile())).rejects.toThrow();
    expectSameBytes(claudeBefore, await snapshot(path.join(home, ".claude")));
  });

  it("refuses when ~/.dawg/settings.json leads into Claude Code's folder", async () => {
    await writeJson(claudeFile(), { autoMode: { allow: ["Claude Code's own"] } });
    const claudeBefore = await snapshot(path.join(home, ".claude"));
    await mkdir(path.join(home, ".dawg"), { recursive: true });
    await symlink(claudeFile(), dawgFile());
    const run = await autoMode(["reset", "--yes"]);
    expect(run.code).toBe(EXIT.error);
    expect(run.stderr).toContain("Refusing to write under a .claude directory");
    expect(run.stderr).toContain("Nothing was changed.");
    expectSameBytes(claudeBefore, await snapshot(path.join(home, ".claude")));
  });

  // Review fix: Claude Code's folder under another name. Its file holds a number JSON cannot
  // hold exactly, which any rewrite would change.
  const claudeText = `{"autoMode":{"allow":["$defaults","Claude Code's own"]},"big":12345678901234567890}\n`;

  it("refuses when ~/.claude is a link to a dotfiles folder and dawg's file a link into it", async () => {
    const dot = path.join(root, "dotfiles", "claude");
    await mkdir(dot, { recursive: true });
    await writeFile(path.join(dot, "settings.json"), claudeText);
    await symlink(dot, path.join(home, ".claude"));
    await mkdir(path.join(home, ".dawg"), { recursive: true });
    await symlink(claudeFile(), dawgFile());
    const before = await snapshot(dot);
    const run = await autoMode(["reset", "--yes"]);
    expect(run.code).toBe(EXIT.error);
    expect(run.stderr).toContain("Claude Code's folder");
    expect(run.stderr).toContain("Nothing was changed.");
    expect(run.stdout).not.toContain("still reads");
    expectSameBytes(before, await snapshot(dot));
  });

  it("refuses when ~/.dawg and ~/.claude are links to one folder", async () => {
    const dot = path.join(root, "dotfiles", "agent");
    await mkdir(dot, { recursive: true });
    await writeFile(path.join(dot, "settings.json"), claudeText);
    await symlink(dot, path.join(home, ".claude"));
    await symlink(dot, path.join(home, ".dawg"));
    const before = await snapshot(dot);
    const run = await autoMode(["reset", "--yes"]);
    expect(run.code).toBe(EXIT.error);
    expect(run.stderr).toContain("Nothing was changed.");
    expectSameBytes(before, await snapshot(dot));
  });

  it("refuses when ~/.dawg itself is a link to ~/.claude", async () => {
    await writeJson(claudeFile(), { autoMode: { allow: ["Claude Code's own"] } });
    const claudeBefore = await snapshot(path.join(home, ".claude"));
    await symlink(path.join(home, ".claude"), path.join(home, ".dawg"));
    const run = await autoMode(["reset", "--yes"]);
    expect(run.code).toBe(EXIT.error);
    expectSameBytes(claudeBefore, await snapshot(path.join(home, ".claude")));
  });

  it("exits 1 and changes nothing when the system refuses the write", async () => {
    await writeJson(dawgFile(), { autoMode: mine });
    const before = await readFile(dawgFile());
    const { chmod } = await import("node:fs/promises");
    await chmod(path.dirname(dawgFile()), 0o500);
    try {
      const run = await autoMode(["reset", "--yes"]);
      expect(run.code).toBe(EXIT.error);
      expect(run.stderr).toContain("could not change ~/.dawg/settings.json");
      expect((await readFile(dawgFile())).equals(before)).toBe(true);
    } finally {
      await chmod(path.dirname(dawgFile()), 0o700);
    }
  });

  it("refuses a file it cannot parse", async () => {
    await mkdir(path.dirname(dawgFile()), { recursive: true });
    await writeFile(dawgFile(), '{ "autoMode": ');
    const run = await autoMode(["reset", "--yes"]);
    expect(run.code).toBe(EXIT.error);
    expect(run.stderr).toContain("is not valid JSON");
    expect(await readFile(dawgFile(), "utf8")).toBe('{ "autoMode": ');
  });

  it("leaves a section that changed after it was shown", async () => {
    await writeJson(dawgFile(), { autoMode: mine });
    const changed = { autoMode: { allow: ["Written meanwhile"] } };
    const run = await autoMode(["reset"], {
      deps: {
        confirm: async () => {
          await writeJson(dawgFile(), changed);
          return true;
        },
      },
    });
    expect(run.code).toBe(EXIT.error);
    expect(run.stderr).toContain("changed after it was shown, so nothing was removed");
    expect(JSON.parse(await readFile(dawgFile(), "utf8"))).toEqual(changed);
  });
});

describe("through the dawg command", () => {
  let h: Harness | null = null;
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  /** Starts the harness with your own autoMode settings; returns the settings file. */
  async function harness(script: ScriptReply[]): Promise<string> {
    h = await startHarness({ script, mock: { kind: "remote" } });
    const settings = path.join(h.home, ".dawg", "settings.json");
    await mkdir(path.dirname(settings), { recursive: true });
    await writeFile(settings, JSON.stringify({ autoMode: { allow: ["$defaults", "Mine"] } }));
    return settings;
  }

  const run = (args: string[]) =>
    (h as Harness).run(args, { env: { HF_HOME: path.join((h as Harness).root, "hf") } });

  it("lists auto-mode in dawg --help, and prints the defaults and the config", async () => {
    await harness([]);
    expect((await run(["--help"])).stdout).toContain("dawg auto-mode <command>");
    const defaults = await run(["auto-mode", "defaults"]);
    expect(defaults.code).toBe(0);
    expect(JSON.parse(defaults.stdout)).toEqual(DEFAULTS);
    const config = await run(["auto-mode", "config"]);
    expect(config.code).toBe(0);
    expect(JSON.parse(config.stdout).allow).toEqual([...DEFAULT_LISTS.allow, "Mine"]);
    expect(config.stderr).toContain("~/.dawg/settings.json: autoMode sets allow");
  });

  it("prints the model's review", async () => {
    await harness([text("No problems found.")]);
    const critique = await run([
      "auto-mode",
      "critique",
      "--endpoint",
      (h as Harness).mock.baseUrl,
    ]);
    expect(critique.code).toBe(0);
    expect(critique.stdout).toBe("No problems found.\n");
  });

  it("resets only with --yes when nobody can be asked", async () => {
    const settings = await harness([]);
    // Standard input is a pipe here: nobody to ask.
    expect((await run(["auto-mode", "reset"])).code).toBe(2);
    expect((await run(["auto-mode", "reset", "--yes"])).code).toBe(0);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({});
  });

  it("exits 1 when the model fails", async () => {
    await harness([httpError(503, "busy")]);
    const failed = await run(["auto-mode", "critique", "--endpoint", (h as Harness).mock.baseUrl]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("The model could not review the entries");
  });
});
