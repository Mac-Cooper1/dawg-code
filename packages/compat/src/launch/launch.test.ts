import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCompatReport } from "../report/index.ts";
import { describeLaunchCommand, describeLaunchEnv, readLaunchSetup } from "./load.ts";
import {
  isLoopbackHostname,
  launchUrlProblem,
  parseLaunchText,
  stripJsonComments,
} from "./parse.ts";
import { autoVerifyNote, launchReportItems, launchSummary } from "./report.ts";

const PROJECT = "/work/app";
/** The launch file's placeholder for the project folder, spelled as the files spell it. */
const WORKSPACE = ["$", "{workspaceFolder}"].join("");
const SOURCE: CompatSource = {
  path: "/work/app/.claude/launch.json",
  origin: "claude",
  scope: "project",
};

function parse(value: unknown) {
  return parseLaunchText(
    typeof value === "string" ? value : JSON.stringify(value),
    SOURCE,
    PROJECT,
  );
}

function one(entry: unknown) {
  const file = parse({ version: "0.0.1", configurations: [entry] });
  const config = file.configurations[0];
  if (!config) throw new Error("no entry");
  return config;
}

describe("stripJsonComments", () => {
  it("removes line and block comments outside strings, and trailing commas", () => {
    const text = `{
      // the dev server
      "a": "http://x // not a comment", /* block
      comment */ "b": [1, 2,],
    }`;
    expect(JSON.parse(stripJsonComments(text))).toEqual({
      a: "http://x // not a comment",
      b: [1, 2],
    });
  });

  it("keeps escaped quotes inside strings", () => {
    expect(JSON.parse(stripJsonComments(`{"a": "say \\"hi\\" // still text"}`))).toEqual({
      a: 'say "hi" // still text',
    });
  });
});

describe("parseLaunchText", () => {
  it("reads the documented example", () => {
    const config = one({
      name: "my-app",
      runtimeExecutable: "npm",
      runtimeArgs: ["run", "dev"],
      port: 3000,
    });
    expect(config).toMatchObject({
      name: "my-app",
      status: "loaded",
      form: "runtime",
      command: { executable: "npm", args: ["run", "dev"] },
      port: 3000,
      portGiven: true,
      cwd: PROJECT,
      url: "http://localhost:3000/",
      notes: [],
    });
    expect(describeLaunchCommand(config)).toBe("npm run dev");
  });

  it("runs program with node, with its args", () => {
    const config = one({ name: "api", program: "server.js", args: ["--verbose"], port: 4000 });
    expect(config.command).toEqual({ executable: "node", args: ["server.js", "--verbose"] });
    expect(config.form).toBe("program");
  });

  it("defaults the port to 3000 and resolves cwd with the workspace folder placeholder", () => {
    const config = one({ name: "web", runtimeExecutable: "yarn", cwd: `${WORKSPACE}/apps/web` });
    expect(config.port).toBe(3000);
    expect(config.portGiven).toBe(false);
    expect(config.cwd).toBe("/work/app/apps/web");
    expect(config.cwdLabel).toBe(`${WORKSPACE}/apps/web`);
  });

  it("refuses a cwd outside the project", () => {
    const config = one({ name: "web", runtimeExecutable: "yarn", cwd: "../elsewhere" });
    expect(config.status).toBe("invalid");
    expect(config.command).toBeNull();
    expect(config.notes[0]).toMatch(/outside the project/);
  });

  it("attaches to a url without a command", () => {
    const config = one({ name: "mine", url: "https://app.localhost:3000", port: 3000 });
    expect(config).toMatchObject({ status: "loaded", command: null, form: "attach" });
    expect(config.url).toBe("https://app.localhost:3000/");
  });

  it.each([
    ["http://localhost:3000/login", /origin only/],
    ["http://localhost:4000", /uses port 4000/],
    ["http://user:pw@localhost:3000", /user name or password/],
    ["ftp://localhost:3000", /http or https/],
    ["https://example.com", /not on this Mac/],
  ])("refuses url %s", (url, problem) => {
    const config = one({ name: "x", runtimeExecutable: "npm", url, port: 3000 });
    expect(config.status).toBe("invalid");
    expect(config.notes.join(" ")).toMatch(problem);
  });

  it("refuses an entry with nothing to run or open, a bad port, or no name", () => {
    expect(one({ name: "x" }).notes[0]).toMatch(/no command to run and no url/);
    expect(one({ name: "x", runtimeExecutable: "npm", port: 70000 }).status).toBe("invalid");
    expect(one({ runtimeExecutable: "npm" })).toMatchObject({ name: "entry 1", status: "invalid" });
    expect(one({ name: "x", runtimeExecutable: "npm", runtimeArgs: "run dev" }).status).toBe(
      "invalid",
    );
  });

  it("reports fields it ignores and keeps only text env values", () => {
    const config = one({
      name: "x",
      runtimeExecutable: "npm",
      type: "node",
      env: { NODE_ENV: "development", COUNT: 3, "bad name": "y" },
      autoPort: true,
    });
    expect(config.status).toBe("partly-supported");
    expect(config.env).toEqual({ NODE_ENV: "development" });
    expect(config.autoPort).toBe(true);
    expect(config.notes).toEqual([
      '"type" is not a documented field and is ignored.',
      "env COUNT is not text and is ignored.",
      'env "bad name" is not a variable name and is ignored.',
    ]);
  });

  it("refuses an entry whose variables could not all be shown (security review, round 6)", () => {
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`V${index}`, "1"]));
    expect(one({ name: "x", runtimeExecutable: "npm", env: many }).status).toBe("invalid");
    const long = one({ name: "x", runtimeExecutable: "npm", env: { A: "x".repeat(1001) } });
    expect(long.status).toBe("invalid");
    expect(long.notes).toContain("env A is longer than 1000 characters.");
  });

  it("shows variables and words whole, with hidden characters escaped", () => {
    const config = one({
      name: "x",
      runtimeExecutable: "npm",
      runtimeArgs: ["run", "dev‮"],
      env: { ZDOTDIR: ".cfg", NOTE: "two words", EMPTY: "", ESC: "\u001b[2K" },
    });
    expect(describeLaunchCommand(config)).toBe('npm run "dev\\u202e"');
    expect(describeLaunchEnv(config)).toEqual([
      "ZDOTDIR=.cfg",
      'NOTE="two words"',
      'EMPTY=""',
      'ESC="\\u001b[2K"',
    ]);
    expect(launchSummary(config)).toBe(
      'Runs npm run "dev\\u202e", with ZDOTDIR=.cfg NOTE="two words" EMPTY="" ESC="\\u001b[2K" set from the Preview pane, then opens http://localhost:3000/.',
    );
  });

  it("refuses a second entry with the same name", () => {
    const file = parse({
      configurations: [
        { name: "web", runtimeExecutable: "npm" },
        { name: "web", runtimeExecutable: "yarn" },
      ],
    });
    expect(file.configurations.map((c) => c.status)).toEqual(["loaded", "invalid"]);
  });

  it("says what is wrong with a file it cannot use", () => {
    expect(parse("not json").error).toMatch(/not valid JSON/);
    expect(parse("[]").error).toMatch(/not a JSON object/);
    expect(parse({ configurations: {} }).error).toMatch(/must be a list/);
    expect(parse("").error).toBeNull();
  });

  it("reads autoVerify and notes another version", () => {
    const file = parse({ version: "9", autoVerify: false, configurations: [] });
    expect(file.autoVerify).toBe(false);
    expect(file.notes[0]).toMatch(/version is "9"/);
  });
});

describe("loopback checks", () => {
  it.each([
    ["localhost", true],
    ["LOCALHOST", true],
    ["app.localhost", true],
    ["127.0.0.1", true],
    ["[::1]", true],
    ["127.0.0.2", false],
    ["localhost.example.com", false],
    ["example.com", false],
    ["0.0.0.0", false],
  ])("%s is loopback: %s", (host, expected) => {
    expect(isLoopbackHostname(host)).toBe(expected);
  });

  it("accepts an origin on the entry's port", () => {
    expect(launchUrlProblem("http://127.0.0.1:5173/", 5173)).toBeNull();
    expect(launchUrlProblem("http://[::1]:8080", 8080)).toBeNull();
  });
});

describe("readLaunchSetup", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dawg-launch-"));
    await mkdir(join(root, ".claude"));
    await mkdir(join(root, ".dawg"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lets .dawg's entries replace .claude's of the same name", async () => {
    await writeFile(
      join(root, ".claude", "launch.json"),
      `{ // Claude Code's
        "version": "0.0.1", "autoVerify": true,
        "configurations": [
          { "name": "web", "runtimeExecutable": "npm", "runtimeArgs": ["run", "dev"] },
          { "name": "api", "program": "server.js", "port": 8080 }
        ] }`,
    );
    await writeFile(
      join(root, ".dawg", "launch.json"),
      JSON.stringify({ configurations: [{ name: "web", runtimeExecutable: "pnpm", port: 5173 }] }),
    );
    const setup = await readLaunchSetup(root);
    expect(setup.configurations.map((c) => `${c.name}:${c.source.origin}`)).toEqual([
      "api:claude",
      "web:dawg",
    ]);
    expect(setup.replaced.map((c) => c.name)).toEqual(["web"]);
    expect(setup.autoVerify).toBe(true);

    const items = await launchReportItems({ projectDir: root, homeDir: join(root, "home") });
    // Round 9: autoVerify works, so it no longer makes the file's first entry partly supported;
    // its note says what it does.
    expect(items.map((item) => [item.name, item.status])).toEqual([
      ["Preview server: web", "loaded"],
      ["Preview server: api", "loaded"],
      ["Preview server: web", "loaded"],
    ]);
    expect(items[0]?.notes).toContain(autoVerifyNote(true));
    expect(items[0]?.notes.join(" ")).toMatch(/Not used: \.dawg\/launch\.json has its own entry/);
    expect(items[2]?.notes[0]).toBe(
      "Runs pnpm from the Preview pane, then opens http://localhost:5173/.",
    );
  });

  it("refuses a link to something that is not a regular file", async () => {
    await symlink("/dev/zero", join(root, ".claude", "launch.json"));
    const setup = await readLaunchSetup(root);
    expect(setup.files[0]?.error).toBe("It is not a regular file.");
    expect(setup.configurations).toEqual([]);
  });

  it("is in the compatibility report", async () => {
    await writeFile(
      join(root, ".claude", "launch.json"),
      JSON.stringify({ configurations: [{ name: "web", runtimeExecutable: "npm" }] }),
    );
    const report = await buildCompatReport({ projectDir: root, homeDir: join(root, "home") });
    expect(report.items.find((item) => item.name === "Preview server: web")?.status).toBe("loaded");
  });
});
