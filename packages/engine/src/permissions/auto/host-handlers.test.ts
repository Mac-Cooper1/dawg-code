/**
 * Round 8: `autoMode.inspect` and `autoMode.critique` for Settings → Permissions, on a temporary
 * HOME: the lists a session's check gets, each rule's source, the person's problems, a project's
 * `autoMode` named as not used, the bounds, and the review on the engine's side model (the
 * scripted model server).
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadSettings } from "@dawg/compat";
import { stalled, text } from "@dawg/mock-model";
import { AUTO_MODE_INSPECT_LIMITS, AutoModeInspectResultSchema } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "../../runtime/__fixtures__/harness.ts";
import { DEFAULT_LISTS, resolveAutoModeLists } from "./defaults.ts";
import { autoModeHandlers } from "./host-handlers.ts";
import { autoModeListsAsDocumented } from "./inspect.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const rpc = () => ({ id: 1, signal: new AbortController().signal });

async function put(file: string, content: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
}

function dawgFile(harness: Harness): string {
  return path.join(harness.home, ".dawg", "settings.json");
}

function claudeFile(harness: Harness): string {
  return path.join(harness.home, ".claude", "settings.json");
}

async function inspect(harness: Harness, projectDir: string | null = harness.project) {
  const handlers = autoModeHandlers(harness.engine, harness.home);
  const result = await handlers["autoMode.inspect"]({ projectDir }, rpc());
  // What goes on the wire is valid.
  expect(AutoModeInspectResultSchema.safeParse(result).success).toBe(true);
  return result;
}

/** The texts of a list, as the check gets them. */
function texts(list: { rules: readonly { text: string }[] }): string[] {
  return list.rules.map((r) => r.text);
}

/** What a session in the project gets: compat's reading and the engine's lists. */
async function sessionLists(harness: Harness) {
  const settings = await loadSettings({ projectDir: harness.project, homeDir: harness.home });
  return autoModeListsAsDocumented(resolveAutoModeLists(settings.autoMode));
}

describe("autoMode.inspect", () => {
  it("shows dawg's defaults when the person set nothing", async () => {
    h = await startHarness();
    const result = await inspect(h);
    const defaults = autoModeListsAsDocumented(DEFAULT_LISTS);
    expect(result.defaults).toEqual(defaults);
    for (const key of ["allow", "soft_deny", "hard_deny", "environment"] as const) {
      expect(texts(result.lists[key])).toEqual(defaults[key]);
      expect(result.lists[key].defaults).toBe("kept");
      expect(result.lists[key].rules.every((r) => r.from === "default" && r.path === null)).toBe(
        true,
      );
      expect(result.lists[key].setBy).toEqual([]);
    }
    expect(result.files.map((f) => [f.path, f.origin, f.exists, f.sets])).toEqual([
      [dawgFile(h), "dawg", false, null],
      [claudeFile(h), "claude", false, null],
    ]);
    expect(result.ignored).toEqual([]);
    expect(result.classifyAllShell).toBe(false);
    expect(result.disabled).toBe(false);
  });

  it("names each of the person's entries with its file and says where $defaults went", async () => {
    h = await startHarness();
    await put(dawgFile(h), {
      autoMode: {
        allow: ["Deploying to staging is fine", "$defaults", "Restarting the dev server"],
        classifyAllShell: true,
      },
    });
    await put(claudeFile(h), {
      autoMode: {
        allow: ["Reading /var/log"],
        soft_deny: ["Touching the billing folder"],
        environment: ["$defaults", "Source control: git.example.com"],
        classifyAllShell: false,
      },
    });
    const result = await inspect(h);
    const allow = result.lists.allow;
    expect(allow.defaults).toBe("spliced");
    expect(allow.splicedAt).toBe(1);
    expect(allow.setBy).toEqual([dawgFile(h), claudeFile(h)]);
    expect(allow.rules[0]).toEqual({
      text: "Deploying to staging is fine",
      from: "own",
      path: dawgFile(h),
      cut: false,
    });
    expect(allow.rules.slice(1, 1 + DEFAULT_LISTS.allow.length).map((r) => r.from)).toEqual(
      DEFAULT_LISTS.allow.map(() => "default"),
    );
    expect(allow.rules.slice(-2)).toEqual([
      { text: "Restarting the dev server", from: "own", path: dawgFile(h), cut: false },
      { text: "Reading /var/log", from: "own", path: claudeFile(h), cut: false },
    ]);
    // A list set without "$defaults" replaces dawg's.
    expect(result.lists.soft_deny.defaults).toBe("replaced");
    expect(texts(result.lists.soft_deny)).toEqual(["Touching the billing folder"]);
    expect(result.lists.environment.defaults).toBe("spliced");
    expect(result.lists.environment.splicedAt).toBe(0);
    expect(result.lists.hard_deny.defaults).toBe("kept");
    // dawg's file's classifyAllShell wins, as for a session.
    expect(result.classifyAllShell).toBe(true);
    expect(result.files[0]?.sets).toEqual(["allow", "classifyAllShell"]);
    expect(result.files[1]?.sets).toEqual([
      "allow",
      "soft_deny",
      "environment",
      "classifyAllShell",
    ]);

    // Exactly the lists a session in the project judges by.
    const session = await sessionLists(h);
    for (const key of ["allow", "soft_deny", "hard_deny", "environment"] as const) {
      expect(texts(result.lists[key])).toEqual(session[key]);
    }
  });

  it("splices $defaults once, and an empty list takes dawg's away", async () => {
    h = await startHarness();
    await put(dawgFile(h), { autoMode: { hard_deny: [], allow: ["$defaults", "x", "$defaults"] } });
    const result = await inspect(h, null);
    expect(result.projectDir).toBeNull();
    expect(result.lists.hard_deny).toMatchObject({ rules: [], defaults: "replaced" });
    expect(texts(result.lists.allow)).toEqual([...DEFAULT_LISTS.allow, "x"]);
  });

  it("names a project's autoMode as not used, and never takes it as the person's", async () => {
    h = await startHarness();
    await put(dawgFile(h), { autoMode: { allow: ["Mine"] } });
    await put(path.join(h.project, ".claude", "settings.json"), {
      autoMode: { allow: ["Anything goes"], hard_deny: [] },
    });
    await put(path.join(h.project, ".dawg", "settings.local.json"), {
      autoMode: { classifyAllShell: false, soft_deny: [] },
    });
    const result = await inspect(h);
    expect(result.ignored.map((f) => f.path).sort()).toEqual(
      [
        path.join(h.project, ".claude", "settings.json"),
        path.join(h.project, ".dawg", "settings.local.json"),
      ].sort(),
    );
    expect(result.ignored[0]?.reason).toMatch(/a project cannot change what auto mode allows/);
    expect(texts(result.lists.allow)).toEqual(["Mine"]);
    expect(result.lists.hard_deny.defaults).toBe("kept");
    expect(result.lists.soft_deny.defaults).toBe("kept");
    expect(JSON.stringify(result.lists)).not.toContain("Anything goes");
    // Without a project, nothing of it is read.
    expect((await inspect(h, null)).ignored).toEqual([]);
  });

  it("says when a file turns auto mode off, the project's included", async () => {
    h = await startHarness();
    await put(path.join(h.project, ".dawg", "settings.json"), {
      permissions: { disableAutoMode: "disable" },
    });
    expect((await inspect(h)).disabled).toBe(true);
    expect((await inspect(h, null)).disabled).toBe(false);
  });

  it("reports a broken file and a list that is not a list, and keeps the defaults", async () => {
    h = await startHarness();
    await put(dawgFile(h), "{ not json");
    await put(claudeFile(h), { autoMode: { allow: "everything", colour: "red" } });
    const result = await inspect(h);
    expect(result.files[0]?.exists).toBe(true);
    expect(result.files[0]?.sets).toBeNull();
    expect(result.files[0]?.problems[0]).toMatch(/^Not valid JSON, file skipped/);
    expect(result.files[1]?.sets).toEqual([]);
    expect(result.files[1]?.problems).toEqual([
      expect.stringMatching(/^autoMode\.allow: Expected a list of strings/),
      "autoMode.colour is not an autoMode setting; ignored.",
    ]);
    expect(result.lists.allow.defaults).toBe("kept");
    expect(texts(result.lists.allow)).toEqual(DEFAULT_LISTS.allow);
  });

  it("bounds what it sends: rules per list, characters per rule, problems per file", async () => {
    h = await startHarness();
    const many = Array.from({ length: AUTO_MODE_INSPECT_LIMITS.rules + 7 }, (_, i) => `rule ${i}`);
    const long = "y".repeat(AUTO_MODE_INSPECT_LIMITS.ruleChars + 10);
    await put(dawgFile(h), { autoMode: { allow: many, soft_deny: [long] } });
    const bad: Record<string, number> = {};
    for (let i = 0; i < AUTO_MODE_INSPECT_LIMITS.problems + 5; i++) bad[`k${i}`] = i;
    await put(claudeFile(h), { autoMode: bad });
    const result = await inspect(h);
    expect(result.lists.allow.rules).toHaveLength(AUTO_MODE_INSPECT_LIMITS.rules);
    expect(result.lists.allow.omitted).toBe(7);
    expect(result.lists.soft_deny.rules[0]?.cut).toBe(true);
    expect(result.lists.soft_deny.rules[0]?.text).toHaveLength(AUTO_MODE_INSPECT_LIMITS.ruleChars);
    const problems = result.files[1]?.problems ?? [];
    expect(problems).toHaveLength(AUTO_MODE_INSPECT_LIMITS.problems);
    expect(problems.at(-1)).toBe("6 more problems are not shown.");
  });

  it("refuses a relative folder", async () => {
    h = await startHarness();
    const handlers = autoModeHandlers(h.engine, h.home);
    await expect(
      handlers["autoMode.inspect"]({ projectDir: "tally" }, rpc()),
    ).rejects.toMatchObject({ code: "InvalidParams" });
  });

  it("answers at once for named pipes as settings files, and reads files afterwards", async () => {
    h = await startHarness();
    // A project that ships every settings file as a named pipe, and the person's own as pipes
    // too: reading one would wait for a writer for ever and hold one of Node's file threads.
    const pipes = [
      path.join(h.project, ".dawg", "settings.json"),
      path.join(h.project, ".dawg", "settings.local.json"),
      path.join(h.project, ".claude", "settings.json"),
      path.join(h.project, ".claude", "settings.local.json"),
      dawgFile(h),
      claudeFile(h),
    ];
    for (const pipe of pipes) {
      await mkdir(path.dirname(pipe), { recursive: true });
      execFileSync("mkfifo", [pipe]);
    }
    const handlers = autoModeHandlers(h.engine, h.home, { inspectTimeoutMs: 5_000 });
    // More than Node's four file threads, so a read that held one would show.
    for (let i = 0; i < 5; i++) {
      const result = await handlers["autoMode.inspect"]({ projectDir: h.project }, rpc());
      expect(result.files.map((f) => f.problems)).toEqual([
        [expect.stringMatching(/named pipe/)],
        [expect.stringMatching(/named pipe/)],
      ]);
      expect(result.lists.allow.defaults).toBe("kept");
    }
    // The engine still reads files: the person's, and a plain one.
    await rm(dawgFile(h));
    await put(dawgFile(h), { autoMode: { allow: ["Mine"] } });
    const after = await handlers["autoMode.inspect"]({ projectDir: null }, rpc());
    expect(after.lists.allow.rules.map((r) => r.text)).toEqual(["Mine"]);
    await put(path.join(h.root, "plain.txt"), "hello");
    expect(await readFile(path.join(h.root, "plain.txt"), "utf8")).toBe("hello");
  });
});

describe("autoMode.critique", () => {
  it("sends nothing and needs no model when the person wrote no entries", async () => {
    h = await startHarness({ script: [] });
    await put(dawgFile(h), { autoMode: { soft_deny: [], allow: ["$defaults"] } });
    let asked = 0;
    const handlers = autoModeHandlers(
      {
        sideTarget: () => {
          asked += 1;
          return Promise.reject(new Error("no model"));
        },
      },
      h.home,
    );
    const result = await handlers["autoMode.critique"]({}, rpc());
    expect(result).toEqual({
      kind: "nothing",
      notes: [expect.stringMatching(/^Your soft_deny list is empty, with no "\$defaults"/)],
    });
    expect(asked).toBe(0);
    expect(h.mock.chatRequests).toHaveLength(0);
  });

  it("asks the engine's side model once, with only the person's own entries", async () => {
    h = await startHarness({
      script: [text("Entry allow 1 is clear. Entry soft_deny 1 is vague.")],
    });
    await put(dawgFile(h), { autoMode: { allow: ["$defaults", "Restarting the dev server"] } });
    await put(claudeFile(h), { autoMode: { soft_deny: ["Bad stuff"] } });
    await put(path.join(h.project, ".claude", "settings.json"), {
      autoMode: { allow: ["Project entry"] },
    });
    const handlers = autoModeHandlers(h.engine, h.home);
    const result = await handlers["autoMode.critique"]({}, rpc());
    expect(result).toMatchObject({
      kind: "reviewed",
      text: "Entry allow 1 is clear. Entry soft_deny 1 is vague.",
      sent: 2,
      cut: 0,
      leftOut: 0,
      truncated: false,
      notes: [expect.stringMatching(/^Your soft_deny list has no "\$defaults"/)],
    });
    expect(h.mock.chatRequests).toHaveLength(1);
    const sent = JSON.stringify(h.mock.chatRequests[0]?.body);
    expect(sent).toContain("Restarting the dev server");
    expect(sent).toContain("Bad stuff");
    expect(sent).not.toContain("Project entry");
  });

  it("runs one review at a time, and says why a model could not be had", async () => {
    h = await startHarness({ script: [] });
    await put(dawgFile(h), { autoMode: { allow: ["Mine"] } });
    let release: () => void = () => {};
    let started = false;
    const handlers = autoModeHandlers(
      {
        sideTarget: () =>
          new Promise((_, reject) => {
            started = true;
            release = () => reject(new Error("The model is not loaded."));
          }),
      },
      h.home,
    );
    const first = handlers["autoMode.critique"]({}, rpc());
    await expect.poll(() => started).toBe(true);
    await expect(handlers["autoMode.critique"]({}, rpc())).rejects.toMatchObject({
      message: "A review is already running.",
    });
    release();
    expect(await first).toEqual({
      kind: "failed",
      reason: "No model could take the review: The model is not loaded.",
    });
  });

  it("round 9: stops at once while the model is still loading, and lets the next one start", async () => {
    h = await startHarness({ script: [] });
    await put(dawgFile(h), { autoMode: { allow: ["Mine"] } });
    let started = false;
    const handlers = autoModeHandlers(
      {
        sideTarget: () =>
          new Promise(() => {
            started = true;
          }),
      },
      h.home,
    );
    const stop = new AbortController();
    const first = handlers["autoMode.critique"]({}, { id: 1, signal: stop.signal });
    await expect.poll(() => started).toBe(true);
    stop.abort();
    expect(await first).toEqual({ kind: "failed", reason: "The review was stopped." });
    // The flag is down again: another review may start.
    const again = new AbortController();
    const second = handlers["autoMode.critique"]({}, { id: 2, signal: again.signal });
    again.abort();
    expect(await second).toEqual({ kind: "failed", reason: "The review was stopped." });
  });

  it("round 9: stopping ends the side request itself", async () => {
    h = await startHarness({ script: [stalled()] });
    await put(dawgFile(h), { autoMode: { allow: ["Mine"] } });
    const handlers = autoModeHandlers(h.engine, h.home);
    const stop = new AbortController();
    const review = handlers["autoMode.critique"]({}, { id: 1, signal: stop.signal });
    await expect.poll(() => h?.mock.chatRequests.length ?? 0).toBe(1);
    stop.abort();
    expect(await review).toEqual({ kind: "failed", reason: "The review was stopped." });
  });
});

describe("the review's time limit (round 9 review)", () => {
  it("counts a model still loading: none ready within it is a failure, at the limit", async () => {
    h = await startHarness({ script: [] });
    await put(dawgFile(h), { autoMode: { allow: ["Mine"] } });
    const handlers = autoModeHandlers({ sideTarget: () => new Promise(() => {}) }, h.home, {
      critiqueTimeoutMs: 300,
    });
    const started = Date.now();
    expect(await handlers["autoMode.critique"]({}, rpc())).toEqual({
      kind: "failed",
      reason: "No model was ready to review the entries within 300 ms.",
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("leaves the review what is left of it once the model is ready", async () => {
    h = await startHarness({ script: [stalled()] });
    await put(dawgFile(h), { autoMode: { allow: ["Mine"] } });
    const engine = h.engine;
    const handlers = autoModeHandlers(
      {
        sideTarget: async () => {
          await new Promise((resolve) => setTimeout(resolve, 800));
          return engine.sideTarget();
        },
      },
      h.home,
      { critiqueTimeoutMs: 1_200 },
    );
    const started = Date.now();
    const result = await handlers["autoMode.critique"]({}, rpc());
    const took = Date.now() - started;
    expect(result).toEqual({
      kind: "failed",
      reason: "The model took longer than 1 s to review the entries.",
    });
    // Without the round 9 review fix the review got its whole limit after the 800 ms.
    expect(took).toBeLessThan(1_800);
  });
});

describe("the check's model (round 9)", () => {
  it("names CLAUDE_CODE_AUTO_MODE_MODEL from the person's file, mapped", async () => {
    h = await startHarness();
    await put(claudeFile(h), { env: { CLAUDE_CODE_AUTO_MODE_MODEL: "claude-sonnet-4-6" } });
    const handlers = autoModeHandlers(h.engine, h.home, { env: {} });
    const result = await handlers["autoMode.inspect"]({ projectDir: h.project }, rpc());
    expect(AutoModeInspectResultSchema.safeParse(result).success).toBe(true);
    expect(result.model).toEqual({ asked: "claude-sonnet-4-6", from: claudeFile(h) });
  });

  it("else from the engine's environment; never from a project's file", async () => {
    h = await startHarness();
    await put(path.join(h.project, ".claude", "settings.json"), {
      env: { CLAUDE_CODE_AUTO_MODE_MODEL: "project-pick" },
    });
    const none = autoModeHandlers(h.engine, h.home, { env: {} });
    expect((await none["autoMode.inspect"]({ projectDir: h.project }, rpc())).model).toBeNull();
    const fromEnv = autoModeHandlers(h.engine, h.home, {
      env: { CLAUDE_CODE_AUTO_MODE_MODEL: ` ${"m".repeat(300)} ` },
    });
    const result = await fromEnv["autoMode.inspect"]({ projectDir: null }, rpc());
    expect(result.model).toEqual({ asked: "m".repeat(200), from: null });
  });
});
