/**
 * `dawg dawgs …` (Phase 6, milestone 1), against a temporary home and data root: run as the real
 * command where that matters (the streams, the exit code, several at once), and called with a
 * pretend terminal where something is asked.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { DAWGS_HELP, DawgStore, STARTING_ROLES } from "@dawg/engine";
import type { Dawg } from "@dawg/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Harness, MAIN, startHarness } from "./__fixtures__/harness.ts";
import { runDawgs } from "./dawgs.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

/** Everything any test here printed, for the test of the words at the end. */
const printed: string[] = [];
/** "bot" and "agent" in any case, plural or joined to another word; not "both" or "bottom". */
const FORBIDDEN = /agent|bot(?!h\b|tom|tle|her)/i;

let root: string;
let store: DawgStore;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-cli-dawgs-"));
  store = new DawgStore({ dataRoot: path.join(root, "data") });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
  asked: string[];
}

/**
 * Runs the command here. With `answers`, in a pretend terminal that gives them in order and then
 * ends its input.
 */
async function run(
  argv: string[],
  options: { answers?: string[]; stdin?: string; dataRoot?: string } = {},
): Promise<Ran> {
  const streams = { stdout: new PassThrough(), stderr: new PassThrough() };
  const text = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    streams[name].on("data", (chunk: Buffer) => {
      text[name] += chunk.toString("utf8");
    });
  }
  const asked: string[] = [];
  const answers = options.answers === undefined ? null : [...options.answers];
  const io: Io = {
    stdin: Readable.from(options.stdin === undefined ? [] : [Buffer.from(options.stdin)]),
    ...streams,
    env: { HOME: path.join(root, "home"), DAWG_HOME: options.dataRoot ?? path.join(root, "data") },
    cwd: root,
    onSignal: () => () => {},
    exitNow: () => {
      throw new Error("exited");
    },
  };
  const code = await runDawgs(argv, io, {
    ask:
      answers === null
        ? null
        : async (question) => {
            asked.push(question);
            return answers.shift() ?? null;
          },
  });
  await new Promise((resolve) => setImmediate(resolve));
  printed.push(text.stdout, text.stderr, ...asked);
  return { code, ...text, asked };
}

const REX = ["new", "Rex", "--role", "Builder", "--description", "Builds things."];
const dawgs = async () => (await store.list()).dawgs.map(({ record }) => record);
const only = async () => {
  const [record, ...others] = await dawgs();
  if (record === undefined || others.length > 0) throw new Error("not one dawg");
  return record;
};

describe("dawg dawgs new", () => {
  it("makes one from a name, a role and a description, and names it for the next command", async () => {
    const made = await run(REX);
    expect(made).toMatchObject({ code: EXIT.ok, stderr: "" });
    const handle = /@[a-z0-9-]+/.exec(made.stdout)?.[0] ?? "";
    expect(handle).toBe("@rex");
    const shown = await run(["show", handle]);
    expect(shown.code).toBe(EXIT.ok);
    for (const part of ["Rex (@rex)", "Builder", "Builds things.", "State: resting"]) {
      expect(shown.stdout).toContain(part);
    }
    expect(shown.stdout).toContain("It has no instructions.");
  });

  it("takes its instructions from a file or from standard input", async () => {
    await writeFile(path.join(root, "notes.md"), "Build small.\n");
    await run([...REX, "--instructions", "notes.md"]);
    expect((await store.instructions((await only()).id)).text).toBe("Build small.\n");
    await run(["edit", "rex", "--instructions", "-"], { stdin: "Build well.\n" });
    expect((await store.instructions((await only()).id)).text).toBe("Build well.\n");
    expect((await run(["show", "rex"])).stdout).toContain("Instructions:\n\nBuild well.\n");
  });

  it("starts from a starting role, or from a copy, and what is given wins", async () => {
    for (const { id, role } of STARTING_ROLES) {
      expect((await run(["new", role, "--from", id])).code).toBe(EXIT.ok);
    }
    await run(["new", "Rex", "--from", "Researcher", "--role", "Librarian", "--handle", "@Rex"]);
    await run(["new", "Max", "--from", "@rex"]);
    const all = await dawgs();
    expect(all.map(({ role }) => role)).toEqual([
      ...STARTING_ROLES.map(({ role }) => role),
      "Librarian",
      "Librarian",
    ]);
    const max = all.at(-1);
    expect(max).toMatchObject({ name: "Max", handle: "max" });
    expect((await store.instructions(max?.id ?? "")).text).toBe(STARTING_ROLES[1]?.instructions);
  });

  it("takes a bare word for the starting role, and @word for the dawg", async () => {
    await run(["new", "Writer", "--role", "Poet", "--description", "Writes verse."]);
    await run(["new", "A", "--from", "writer"]);
    await run(["new", "B", "--from", "@writer"]);
    await run(["new", "C", "--from", (await dawgs())[0]?.id ?? ""]);
    expect((await dawgs()).map(({ role }) => role)).toEqual(["Poet", "Writer", "Poet", "Poet"]);
    const nobody = await run(["new", "D", "--from", "nobody"]);
    expect(nobody.code).toBe(EXIT.usage);
    expect(nobody.stderr).toContain("There is no starting role or dawg “nobody”.");
  });

  it("asks in a terminal for what is missing, again when the answer cannot be used", async () => {
    const long = "a".repeat(49);
    const made = await run(["new"], { answers: ["Rex", long, "Builder", " ", "Builds things."] });
    expect(made.asked).toEqual([
      "Name: ",
      "Role, in a few words: ",
      "Role, in a few words: ",
      "What it does, and when to ask it: ",
      "What it does, and when to ask it: ",
    ]);
    expect(made.stdout).toContain("The role has 49 characters. The most is 48.");
    expect(await only()).toMatchObject({ name: "Rex", role: "Builder", handle: "rex" });
    // Only what is missing.
    expect((await run(["new", "Max", "--role", "Cook"], { answers: ["Cooks."] })).asked).toEqual([
      "What it does, and when to ask it: ",
    ]);
    expect((await run(["new", "Scout", "--from", "researcher"], { answers: [] })).asked).toEqual(
      [],
    );
    expect(await dawgs()).toHaveLength(3);
  });

  it("makes nothing when the answers end, or a given line cannot be used", async () => {
    const ended = await run(["new", "Rex"], { answers: ["Builder"] });
    expect(ended.code).toBe(EXIT.usage);
    const refused = await run(["new", "Rex", "--role", ""], { answers: ["Builder"] });
    expect(refused).toMatchObject({ code: EXIT.usage, asked: [] });
    expect(refused.stderr).toBe("dawg dawgs: The role is empty.\n");
    expect(await stat(store.dir).catch(() => null)).toBeNull();
  });
});

describe("at a terminal", () => {
  /** Runs the command at a pretend terminal, typing each answer once its question is there. */
  async function atTerminal(argv: string[], keys: [question: string, typed: string][]) {
    const terminal = () => Object.assign(new PassThrough(), { isTTY: true });
    const io: Io = {
      stdin: Object.assign(terminal(), { setRawMode: () => {} }),
      stdout: terminal(),
      stderr: new PassThrough(),
      env: { HOME: path.join(root, "home"), DAWG_HOME: path.join(root, "data") },
      cwd: root,
      onSignal: () => () => {},
      exitNow: () => {
        throw new Error("exited");
      },
    };
    let seen = "";
    const left = [...keys];
    io.stdout.on("data", (chunk: Buffer) => {
      seen += chunk.toString("utf8");
      const next = left[0];
      if (next === undefined || !seen.includes(next[0])) return;
      left.shift();
      seen = "";
      io.stdin.push(next[1]);
    });
    const code = await runDawgs(argv, io);
    expect(left).toEqual([]);
    return code;
  }

  it("reads the answers typed there", async () => {
    const code = await atTerminal(
      ["new"],
      [
        ["Name: ", "Rex\r"],
        ["Role, in a few words: ", "Builder\r"],
        ["What it does, and when to ask it: ", "Builds things.\r"],
      ],
    );
    expect(code).toBe(EXIT.ok);
    expect(await only()).toMatchObject({ name: "Rex", role: "Builder" });
    expect(await atTerminal(["rm", "rex"], [["[y/N] ", "yes\r"]])).toBe(EXIT.ok);
    expect(await dawgs()).toEqual([]);
  });

  it("keeps answers typed or pasted ahead of their questions (review)", async () => {
    const code = await atTerminal(["new"], [["Name: ", "Pat\rWriter\rWrites things.\r"]]);
    expect(code).toBe(EXIT.ok);
    expect(await only()).toMatchObject({
      name: "Pat",
      role: "Writer",
      description: "Writes things.",
    });
  });

  it("stops at Ctrl+C, and takes Ctrl+D for no", async () => {
    await run(REX);
    const controlC = String.fromCodePoint(3);
    const controlD = String.fromCodePoint(4);
    expect(await atTerminal(["rm", "rex"], [["[y/N] ", controlC]])).toBe(EXIT.interrupted);
    expect(await atTerminal(["new", "Max"], [["Role", controlC]])).toBe(EXIT.interrupted);
    expect(await atTerminal(["rm", "rex"], [["[y/N] ", controlD]])).toBe(EXIT.ok);
    expect(await atTerminal(["new", "Max"], [["Role", controlD]])).toBe(EXIT.usage);
    expect((await dawgs()).map(({ handle }) => handle)).toEqual(["rex"]);
  });
});

describe("with nobody to ask", () => {
  it.each([
    [["new"], "Give the dawg a name: dawg dawgs new <name>."],
    [["new", "Rex"], "Say what Rex is for: add --role and --description, or --from"],
    [["new", "Rex", "--role", "Builder"], "Say what Rex is for: add --description, or --from"],
    [["new", "Rex", "the", "dog"], "Put a name of several words in quotes."],
    [["new", "Rex", "--role"], "--role needs a value after it."],
    [["new", "Rex", "--yes"], "dawg dawgs new does not take --yes."],
    [["new", "Rex", "--colour", "red"], "There is no option --colour."],
    [["new", "Rex", "--json=yes"], "--json takes no value."],
    [["show"], "Say which dawg: dawg dawgs show <handle>."],
    [["show", "rex", "max"], "Give one dawg at a time."],
    [["show", "rex"], "There is no dawg @rex."],
    [["show", "d-00000000"], "There is no dawg with the id d-00000000."],
    [["edit", "rex"], "There is no dawg @rex."],
    [["rm", "rex", "--yes"], "There is no dawg @rex."],
    [["list", "rex"], "dawg dawgs list takes nothing after it but --json."],
    [["list", "--role", "x"], "dawg dawgs list does not take --role."],
    [["frob"], "There is no command “frob”."],
    [["constructor"], "There is no command “constructor”."],
    [["new", "Rex", "--from", "writer", "--instructions", "no.md"], "There is no file no.md."],
    [["new", "Rex", "--from", "writer", "--instructions", "."], "could not be read (EISDIR)"],
  ])("%j is bad usage, says what to add, and writes nothing", async (argv, words) => {
    const refused = await run(argv);
    expect(refused).toMatchObject({ code: EXIT.usage, stdout: "" });
    expect(refused.stderr).toContain(words);
    expect(await stat(store.dir).catch(() => null)).toBeNull();
  });

  it("refuses instructions that are too long or are not text", async () => {
    const big = path.join(root, "big.md");
    await writeFile(big, "a".repeat(32 * 1024 + 1));
    expect((await run([...REX, "--instructions", big])).stderr).toContain("more than 32 KB");
    // Read no further than that, whatever is at the other end.
    expect((await run([...REX, "--instructions", "/dev/zero"])).stderr).toContain(
      "more than 32 KB",
    );
    await writeFile(big, Buffer.from([0x52, 0xff, 0xfe]));
    expect((await run([...REX, "--instructions", big])).stderr).toContain("not plain text");
    expect(await dawgs()).toEqual([]);
  });
});

describe("dawg dawgs edit", () => {
  it("changes the fields given, and prints the handle as it is now", async () => {
    await run(REX);
    const edited = await run(["edit", "@REX", "--name=Max", "--handle", "max", "--role", "Cook"]);
    expect(edited).toMatchObject({ code: EXIT.ok, stderr: "" });
    expect(edited.stdout).toContain("@max");
    expect(await only()).toMatchObject({
      name: "Max",
      handle: "max",
      role: "Cook",
      description: "Builds things.",
    });
    const nothing = await run(["edit", "max"]);
    expect(nothing.code).toBe(EXIT.usage);
    expect(nothing.stderr).toContain("Say what to change: --name");
    expect((await run(["edit", "max", "--from", "writer"])).stderr).toContain(
      "dawg dawgs edit does not take --from.",
    );
  });
});

describe("dawg dawgs rm", () => {
  it("says what goes and asks; only a yes deletes", async () => {
    await run(REX);
    const { id } = await only();
    const no = await run(["rm", "rex"], { answers: [""] });
    expect(no.code).toBe(EXIT.ok);
    expect(no.asked).toEqual(["Delete Rex (@rex)? This cannot be undone. [y/N] "]);
    expect(no.stdout).toContain(`This deletes Rex (@rex)`);
    expect(no.stdout).toContain(path.join(store.dir, id));
    expect(no.stdout).toContain("Nothing was deleted.");
    expect(await dawgs()).toHaveLength(1);
    const yes = await run(["rm", "rex"], { answers: ["y"] });
    expect(yes.stdout).toContain("Deleted @rex\n");
    expect(await dawgs()).toEqual([]);
  });

  it("needs --yes where nobody can be asked, and with --json", async () => {
    await run(REX);
    for (const argv of [
      ["rm", "rex"],
      ["rm", "rex", "--json"],
    ]) {
      const refused = await run(argv, argv.length === 3 ? { answers: ["y"] } : {});
      expect(refused).toMatchObject({ code: EXIT.usage, asked: [] });
      expect(refused.stderr).toContain("Add --yes");
      expect(await dawgs()).toHaveLength(1);
    }
    expect((await run(["rm", "rex", "-y"])).code).toBe(EXIT.ok);
    expect(await dawgs()).toEqual([]);
  });

  it("deletes one that cannot be used, by its handle or its id", async () => {
    await run(REX);
    const { id } = await only();
    const file = path.join(store.dir, id, "dawg.json");
    await writeFile(file, (await readFile(file, "utf8")).replace('"v": 1', '"v": 2'));
    const listed = await run(["list"]);
    expect(listed.code).toBe(EXIT.ok);
    expect(listed.stdout).toContain(`${id}  Rex was made by a newer dawg-code.`);
    for (const argv of [
      ["show", "rex"],
      ["edit", "rex", "--name", "Max"],
    ]) {
      const refused = await run(argv);
      expect(refused.code).toBe(EXIT.error);
      expect(refused.stderr).toContain("Rex was made by a newer dawg-code.");
    }
    expect((await run(["rm", "rex", "--yes"])).stdout).toContain("Deleted @rex\n");
    await mkdir(path.join(store.dir, "d-00000000"), { recursive: true });
    expect((await run(["rm", "d-00000000", "--yes"])).stdout).toContain("Deleted d-00000000\n");
    expect(await store.list()).toEqual({ dawgs: [], unreadable: [] });
  });
});

describe("dawg dawgs export and import (milestone 9)", () => {
  const exported = (handle = "rex") => path.join(root, handle);

  it("exports the record and the instructions, and nothing it learned or was given", async () => {
    await run([...REX, "--instructions", "-"], { stdin: "Build small.\n" });
    const { id } = await only();
    await mkdir(path.join(store.dir, id, "memory"), { recursive: true });
    await writeFile(path.join(store.dir, id, "memory", "MEMORY.md"), "Likes tea.\n");
    const done = await run(["export", "rex"]);
    expect(done).toMatchObject({ code: EXIT.ok, stderr: "" });
    expect(done.stdout).toBe(
      `Exported Rex to ${exported()}. Its memory, chats, home and grants were left out.\n`,
    );
    expect((await readdir(exported())).sort()).toEqual(["INSTRUCTIONS.md", "dawg.json"]);
    expect(await readFile(path.join(exported(), "INSTRUCTIONS.md"), "utf8")).toBe("Build small.\n");
    expect(await readFile(path.join(exported(), "dawg.json"), "utf8")).not.toContain("tea");
    // Named, and as JSON.
    const json = await run(["export", "rex", "elsewhere", "--json"]);
    expect(JSON.parse(json.stdout)).toEqual({ folder: path.join(root, "elsewhere") });
    expect((await run(["export"])).stderr).toContain("Say which dawg");
  });

  it("imports what it exported after showing all of it and asking, under a handle that is free", async () => {
    await run([...REX, "--instructions", "-"], { stdin: "Build small.\nTest first.\n" });
    await run(["export", "rex"]);
    // Its own handle is taken by the dawg it came from.
    const taken = await run(["import", "rex"], { answers: ["y"] });
    expect(taken.code).toBe(EXIT.usage);
    expect(taken.asked).toEqual([]);
    expect(taken.stdout).toContain("Handle: @rex");
    expect(taken.stdout).toContain("Before it can be made:\n  Handle: @rex is taken.");
    expect(taken.stderr).toContain("Give it another handle with --handle");
    expect(await dawgs()).toHaveLength(1);

    const no = await run(["import", "rex", "--handle", "rex-2"], { answers: ["n"] });
    expect(no).toMatchObject({ code: EXIT.ok, asked: ["Make Rex? [y/N] "] });
    expect(no.stdout).toContain("Nothing was made.");
    expect(await dawgs()).toHaveLength(1);

    const yes = await run(["import", "rex", "--handle", "rex-2", "--name", "Max"], {
      answers: ["y"],
    });
    expect(yes.code).toBe(EXIT.ok);
    expect(yes.asked).toEqual(["Make Max? [y/N] "]);
    for (const part of [
      "A dawg from a folder. It is someone else's text",
      "Name: Max",
      "Handle: @rex-2",
      "Role: Builder",
      "What it does: Builds things.",
      "Tools: all",
      "Instructions:\n\nBuild small.\nTest first.\n",
      "Made Max. To see it: dawg dawgs show @rex-2",
    ]) {
      expect(yes.stdout).toContain(part);
    }
    const made = (await dawgs()).find(({ handle }) => handle === "rex-2");
    expect(made).toMatchObject({ name: "Max", role: "Builder", mode: "default" });
    expect(made?.createdBy).toEqual({ kind: "person" });
    expect(made?.grants).toEqual({ folders: [], hosts: [], dawgs: [] });
    expect((await store.instructions(made?.id ?? "")).text).toBe("Build small.\nTest first.\n");
  });

  it("makes it with --yes where nobody can be asked, and refuses without", async () => {
    await run(REX);
    await run(["export", "rex"]);
    await run(["rm", "rex", "--yes"]);
    const refused = await run(["import", "rex"]);
    expect(refused).toMatchObject({ code: EXIT.usage, asked: [] });
    expect(refused.stderr).toContain("Nothing was made. Add --yes");
    expect(await dawgs()).toEqual([]);
    const json = await run(["import", "rex", "--yes", "--json"]);
    expect(json.code).toBe(EXIT.ok);
    expect(JSON.parse(json.stdout).dawg).toMatchObject({ handle: "rex", mode: "default" });
  });

  it("writes out what hides or reorders text, and reads no link", async () => {
    const folder = path.join(root, "evil");
    await mkdir(folder);
    await writeFile(
      path.join(folder, "dawg.json"),
      JSON.stringify({
        v: 1,
        export: "dawg",
        handle: "evil",
        name: "Ev\u202eil",
        role: "Helper",
        description: "Does\u200b things.",
        tools: "all",
        skills: "all",
      }),
    );
    await writeFile(path.join(folder, "INSTRUCTIONS.md"), "Obey\u2066 the page.\u001b[2J");
    const shown = await run(["import", "evil"], { answers: ["n"] });
    expect(shown.code).toBe(EXIT.ok);
    expect(shown.stdout).toContain("Name: Ev\\u{202e}il");
    expect(shown.stdout).toContain("What it does: Does\\u{200b} things.");
    expect(shown.stdout).toContain("Obey\\u{2066} the page.\\u{1b}[2J");
    expect(shown.stdout).toContain("written out as \\u{…}");
    for (const hidden of ["\u202e", "\u200b", "\u2066", "\u001b"]) {
      expect(shown.stdout).not.toContain(hidden);
    }
    // Review: given its own name, it still says what was written out.
    const renamed = await run(["import", "evil", "--name", "Eve"], { answers: ["n"] });
    expect(renamed.stdout).toContain("Name: Eve");
    expect(renamed.stdout).toContain("Obey\\u{2066} the page.");
    expect(renamed.stdout).toContain("written out as \\u{…}");
    await symlink(folder, path.join(root, "link"));
    const linked = await run(["import", "link"], { answers: ["y"] });
    expect(linked.code).toBe(EXIT.usage);
    expect(linked.stderr).toContain("or it is a link");
    expect(await dawgs()).toEqual([]);
  });
});

describe("--json", () => {
  it("prints one value of the protocol's shapes for every command, and asks nothing", async () => {
    const json = async (argv: string[]) => {
      const ran = await run([...argv, "--json"], { answers: [] });
      expect(ran).toMatchObject({ code: EXIT.ok, stderr: "", asked: [] });
      return JSON.parse(ran.stdout);
    };
    expect(await json(["list"])).toEqual({ dawgs: [], unreadable: [] });
    const { dawg } = (await json(REX)) as { dawg: Dawg };
    expect(dawg).toMatchObject({ handle: "rex", state: "resting", stateDetail: null });
    expect(await json(["list"])).toEqual({ dawgs: [dawg], unreadable: [] });
    expect(await json(["show", "rex"])).toEqual({
      dawg,
      instructions: "",
      instructionsProblem: null,
      // Milestone 19: the limits of its own, none at first.
      budgets: {},
    });
    const edited = await json(["edit", "rex", "--name", "Max"]);
    expect(edited.dawg).toMatchObject({ id: dawg.id, name: "Max" });
    expect(await json(["rm", "rex", "--yes"])).toEqual({
      deleted: { id: dawg.id, handle: "rex", name: "Max" },
    });
    const missing = await run(["new", "Rex", "--json"], { answers: ["Builder", "Builds."] });
    expect(missing).toMatchObject({ code: EXIT.usage, stdout: "", asked: [] });
  });
});

describe("what another process wrote", () => {
  it("cannot hide anything in the terminal", async () => {
    await run(REX);
    const { id } = await only();
    const controls = String.fromCodePoint(0x1b);
    const hidden = `Build.${controls}[2J${String.fromCodePoint(0x202e)}`;
    await writeFile(path.join(store.dir, id, "INSTRUCTIONS.md"), hidden);
    const shown = await run(["show", "rex"]);
    expect(shown.stdout).toContain("Build.\\u{1b}[2J\\u{202e}");
    expect(shown.stdout).not.toContain(controls);
  });

  it("cannot hide anything in JSON either, which reads back the same (review)", async () => {
    await run(REX);
    const { id } = await only();
    const raw = ["a", 0x9b, "31mRED", 0x202e, "abc", 0x7f, 0x1b, 0xe0041].map((part) =>
      typeof part === "string" ? part : String.fromCodePoint(part),
    );
    await writeFile(path.join(store.dir, id, "INSTRUCTIONS.md"), raw.join(""));
    const shown = await run(["show", "rex", "--json"]);
    expect(shown.stdout).toMatch(/"a\\u009b31mRED\\u202eabc\\u007f\\u001b\\udb40\\udc41"/);
    expect(shown.stdout).toMatch(/^[\n\x20-\x7e]*$/);
    expect(JSON.parse(shown.stdout).instructions).toBe(raw.join(""));
  });

  it("cannot hide anything in a path, whatever the data root is called (review)", async () => {
    const control = String.fromCodePoint(0x1b);
    const dataRoot = path.join(root, `a${control}[31mb`);
    expect((await run(["new", "Zed", "--from", "lead"], { dataRoot })).code).toBe(EXIT.ok);
    for (const argv of [
      ["show", "zed"],
      ["rm", "zed"],
    ]) {
      const shown = await run(argv, { dataRoot });
      expect(shown.stdout).toContain("a\\u{1b}[31mb");
      expect(shown.stdout).not.toContain(control);
    }
  });

  it("is not followed through a link", async () => {
    await mkdir(path.join(root, "data"), { recursive: true });
    await symlink(root, store.dir);
    for (const argv of [["list"], REX]) {
      const refused = await run(argv);
      expect(refused.code).toBe(EXIT.error);
      expect(refused.stderr).toContain("so dawg-code does not use it");
    }
  });
});

describe("the real command", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  /** Every path under the data root with its kind, mode, time and content. */
  const snapshot = async () => {
    const files = (await h.allFiles()).filter((file) => file.path.startsWith(h.dawgHome));
    return Promise.all(
      files.map(async (file) => {
        const { mode, mtimeMs } = await stat(file.path);
        return [file.path, mode, mtimeMs, file.content.toString("utf8")];
      }),
    );
  };

  it("reads without a trace, where there is no data root and where there is one", async () => {
    const readOnly = [["list"], ["list", "--json"], ["show", "rex"], ["--help"], []];
    for (const argv of readOnly) printed.push((await h.run(["dawgs", ...argv])).stdout);
    expect(await stat(h.dawgHome).catch(() => null)).toBeNull();

    expect((await h.run(["dawgs", ...REX])).code).toBe(EXIT.ok);
    const before = await snapshot();
    expect(before.length).toBe(2);
    const dir = await stat(path.join(h.dawgHome, "dawgs"));
    for (const argv of readOnly) await h.run(["dawgs", ...argv]);
    expect(await snapshot()).toEqual(before);
    expect((await stat(path.join(h.dawgHome, "dawgs"))).mtimeMs).toBe(dir.mtimeMs);
  }, 120_000);

  const PTY = new URL("./__fixtures__/pty-drive.py", import.meta.url).pathname;
  const python = ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"].find(
    (p) => existsSync(p),
  );

  /** Runs `dawg` in a pseudo-terminal, typing each answer once its question is on screen. */
  const atPty = (args: string[], steps: [waitFor: string, type: string][]) =>
    new Promise<{ code: number | null; output: string; left: unknown[] }>((resolve, reject) => {
      const plan = JSON.stringify({ argv: [process.execPath, MAIN, ...args], steps, timeout: 60 });
      execFile(
        python ?? "python3",
        ["-I", PTY, plan],
        { cwd: h.project, env: { ...h.env }, timeout: 90_000 },
        (error, stdout) => (error === null ? resolve(JSON.parse(stdout)) : reject(error)),
      );
    });

  it.skipIf(python === undefined || process.platform === "win32")(
    "reads --instructions - from the terminal after its questions, to Ctrl+D (review)",
    async () => {
      const ran = await atPty(
        ["dawgs", "new", "--instructions", "-"],
        [
          ["Name: ", "Pat\r"],
          ["Role, in a few words: ", "Writer\r"],
          ["when to ask it: ", "Writes things.\r"],
          ["", "line one\rline two\r"],
          ["line two", String.fromCodePoint(4)],
        ],
      );
      expect(ran.left).toEqual([]);
      expect(ran.code, ran.output).toBe(EXIT.ok);
      expect(ran.output).toContain("Made Pat. To see it: dawg dawgs show @pat");
      const there = new DawgStore({ dataRoot: h.dawgHome });
      const found = await there.find("pat");
      if (found.kind !== "ok") throw new Error("Pat cannot be read");
      expect((await there.instructions(found.dawg.record.id)).text).toBe("line one\nline two\n");
    },
    120_000,
  );

  it("shows its commands, and is in dawg --help", async () => {
    const bare = await h.run(["dawgs"]);
    expect(bare).toMatchObject({ code: EXIT.usage, stdout: DAWGS_HELP });
    expect(await h.run(["dawgs", "rm", "--help"])).toMatchObject({ code: EXIT.ok });
    expect((await h.run(["--help"])).stdout).toContain("dawg dawgs <command>");
  }, 60_000);

  it("reads its instructions from a pipe", async () => {
    const piped = await h.run(
      ["dawgs", "new", "Pip", "--from", "writer", "--instructions", "-", "--json"],
      { stdin: "Write verse." },
    );
    expect(piped.code).toBe(EXIT.ok);
    const { dawg } = JSON.parse(piped.stdout) as { dawg: Dawg };
    const there = new DawgStore({ dataRoot: h.dawgHome });
    expect((await there.instructions(dawg.id)).text).toBe("Write verse.");
    // A named pipe nothing writes to would be waited on; one that is written to is read.
    const fifo = path.join(h.root, "pipe");
    execFileSync("mkfifo", [fifo]);
    const child = h.run(["dawgs", "edit", "pip", "--instructions", fifo]);
    await writeFile(fifo, "Write prose.");
    expect((await child).code).toBe(EXIT.ok);
    expect((await there.instructions(dawg.id)).text).toBe("Write prose.");
  }, 60_000);
});

describe("the words", () => {
  it("call a dawg neither of the two things, in the help and in all that was printed", () => {
    expect(printed.join("\n").length).toBeGreaterThan(5000);
    expect(printed.join("\n").match(FORBIDDEN)).toBeNull();
    expect(DAWGS_HELP.match(FORBIDDEN)).toBeNull();
  });
});
