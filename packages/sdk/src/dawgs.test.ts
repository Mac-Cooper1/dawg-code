/**
 * Phase 6, milestone 19: dawgs in the library. `listDawgs()` reads the roster and changes nothing;
 * `options.dawg.handle` runs a query in a chat of that dawg, under the dawg's own setup; and no
 * option or answer of a program changes the dawg.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createEngine, DAWG_CORE, DawgDesk } from "@dawg/engine";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionMode } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { collect, type Harness, startHarness } from "./__fixtures__/harness.ts";
import {
  type HookCallback,
  listDawgs,
  type Options,
  type PermissionUpdate,
  query,
  type SDKMessage,
} from "./index.ts";

let h: Harness;
let desk: DawgDesk;
afterEach(() => h?.close());

/** Rex, and Scout, in the harness's data root. */
async function start(script: Parameters<typeof startHarness>[0] = {}) {
  h = await startHarness(script);
  desk = new DawgDesk({ dataRoot: h.dawgHome });
  const rex = (
    await desk.store.create({ name: "Rex", role: "Researcher", description: "Finds sources." })
  ).record;
  const scout = (
    await desk.store.create({ name: "Scout", role: "Tester", description: "Tries things." })
  ).record;
  return { rex, scout };
}

const folder = (id: string, ...rest: string[]) => path.join(h.dawgHome, "dawgs", id, ...rest);
const ask = (prompt: string, options: Options) =>
  collect(query({ prompt, options: h.options(options) }));
const withRex = (more: NonNullable<Options["dawg"]> = {}) => ({
  dawg: { ...h.options().dawg, handle: "rex", ...more },
});
const initOf = (messages: SDKMessage[]) => {
  const [first] = messages;
  if (first?.type !== "system" || first.subtype !== "init") throw new Error("no init message");
  return first;
};
const systemOf = (n: number) => String((h.mock.messages(n)[0] as { content: unknown }).content);

describe("listDawgs", () => {
  it("lists every dawg and what it does, and leaves the data folder as it is", async () => {
    const { rex, scout } = await start();
    await desk.store.update(scout.id, { paused: true });
    await mkdir(folder("d-brokenxx"));
    await writeFile(folder("d-brokenxx", "dawg.json"), "{");
    const look = async () => {
      const names = (await readdir(h.dawgHome, { recursive: true })).sort();
      return Promise.all(
        names.map(async (name) => {
          const info = await lstat(path.join(h.dawgHome, name));
          const file = path.join(h.dawgHome, name);
          return [name, info.mtimeMs, info.isFile() ? await readFile(file, "utf8") : null];
        }),
      );
    };
    const before = await look();
    expect(await listDawgs({ env: h.env })).toEqual([
      {
        id: rex.id,
        name: "Rex",
        handle: "rex",
        role: "Researcher",
        description: "Finds sources.",
        state: "resting",
      },
      expect.objectContaining({ handle: "scout", state: "paused" }),
    ]);
    expect(await look()).toEqual(before);
    const none = path.join(h.root, "none");
    expect(await listDawgs({ env: { ...h.env, DAWG_HOME: none } })).toEqual([]);
    expect(existsSync(none)).toBe(false);
  });
});

describe("a query with a dawg's handle", () => {
  it("runs in a new chat of the dawg, in one it resumes, its latest, or a copy", async () => {
    const { rex, scout } = await start({
      script: ["One.", "Two.", "Three.", "Four.", "Five.", "Six.", "Seven.", "Eight."].map((t) =>
        text(t),
      ),
    });
    const first = await ask("Hello", { ...withRex(), systemPrompt: "You are a pirate." });
    expect(first.error).toBeNull();
    const { cwd, session_id: id } = initOf(first.messages);
    expect(cwd).toBe(folder(rex.id, "home"));
    expect(systemOf(0).startsWith(DAWG_CORE)).toBe(true);
    expect(systemOf(0)).toContain("You are Rex (@rex)");
    expect(systemOf(0)).not.toContain("pirate");
    expect(h.stderr()).toContain("a chat with a dawg, whose own instructions");
    expect(await readdir(folder(rex.id, "chats"))).toContain(`${id}.jsonl`);

    const chat = (options: Options) =>
      ask("And now?", options).then(({ messages, error }) => {
        expect(error).toBeNull();
        return initOf(messages).session_id;
      });
    expect(await chat({ dawg: { ...withRex().dawg, handle: "@REX" }, resume: id })).toBe(id);
    expect(JSON.stringify(h.mock.messages(1))).toContain("One.");
    const second = await chat(withRex());
    expect(second).not.toBe(id);
    expect(await chat({ ...withRex(), continue: true })).toBe(second);
    const copy = await chat({ ...withRex(), resume: id, forkSession: true });
    expect([id, second]).not.toContain(copy);
    expect(JSON.stringify(h.mock.messages(4))).toContain("One.");
    expect(
      (await readdir(folder(rex.id, "chats"))).filter((n) => n.endsWith(".jsonl")),
    ).toHaveLength(3);

    // Review: a chat the person archived is put away: `continue` passes it by, `resume` opens it.
    const engine = createEngine({
      storeRoot: h.dawgHome,
      homeDir: h.home,
      models: {
        connect: async () => {
          throw new Error("No model is asked for here.");
        },
      },
    });
    for (const archived of [copy, second]) await engine.archiveSession(archived, true);
    expect(await chat({ ...withRex(), continue: true })).toBe(id);
    await engine.archiveSession(id, true);
    await engine.close();
    const fresh = await chat({ ...withRex(), continue: true });
    expect([id, second, copy]).not.toContain(fresh);
    expect(await chat({ ...withRex(), resume: second })).toBe(second);

    // Another dawg's chat, no dawg, and a coding session are refused before any request.
    const requests = h.mock.chatRequests.length;
    const refused = async (options: Options) => String((await ask("Hi", options)).error);
    const scouts = { dawg: { ...withRex().dawg, handle: "scout" } };
    expect(await refused({ ...scouts, resume: id })).toContain(`Scout has no chat ${id}`);
    expect(await refused({ ...scouts, resume: id, forkSession: true })).toContain("has no chat");
    expect(await refused({ dawg: { ...withRex().dawg, handle: "pat" } })).toContain(
      "There is no dawg @pat. There are @rex, @scout.",
    );
    expect(h.mock.chatRequests).toHaveLength(requests);
    expect(scout.id).not.toBe(rex.id);
  }, 120_000);

  it("takes no setup from the program: it is refused at once", async () => {
    await start();
    const bad: Options[] = [
      { mcpServers: { mine: { command: "true" } } },
      { strictMcpConfig: true },
      { agents: { helper: { description: "Helps.", prompt: "Help." } } },
      { outputFormat: { type: "json_schema", schema: { type: "object" } } },
    ];
    for (const options of bad) {
      const [name = ""] = Object.keys(options);
      expect(() =>
        query({ prompt: "Hi", options: h.options({ ...options, ...withRex() }) }),
      ).toThrow(new RegExp(`leave out ${name}`));
    }
    expect(() => query({ prompt: "Hi", options: h.options(withRex({ handle: " " })) })).toThrow(
      "dawg.handle is a dawg's handle",
    );
    // Nothing given is nothing to refuse.
    const none = h.options({ ...withRex(), mcpServers: {}, agents: {}, strictMcpConfig: false });
    expect(() => query({ prompt: "Hi", options: none }).close()).not.toThrow();
  });
});

describe("a program's mode for a dawg's chat", () => {
  it.each<{ dawg: PermissionMode; asked: PermissionMode; has: PermissionMode; by: string }>([
    { dawg: "default", asked: "acceptEdits", has: "default", by: "permissionMode" },
    { dawg: "default", asked: "bypassPermissions", has: "default", by: "permissionMode" },
    { dawg: "default", asked: "dontAsk", has: "dontAsk", by: "permissionMode" },
    { dawg: "acceptEdits", asked: "default", has: "default", by: "settings" },
    { dawg: "plan", asked: "default", has: "plan", by: "settings" },
    { dawg: "default", asked: "acceptEdits", has: "default", by: "setPermissionMode" },
    { dawg: "acceptEdits", asked: "plan", has: "plan", by: "setPermissionMode" },
  ])(
    "is $has when $by asks for $asked and the dawg has $dawg, and the dawg keeps its own",
    async ({ dawg, asked, has, by }) => {
      const { rex } = await start({ script: [text("Yes."), text("Yes.")] });
      await desk.store.update(rex.id, { mode: dawg as "default" });
      const before = await readFile(folder(rex.id, "dawg.json"), "utf8");
      const options: Options = { ...withRex(), allowDangerouslySkipPermissions: true };
      if (by === "permissionMode") options.permissionMode = asked;
      if (by === "settings") options.settings = { permissions: { defaultMode: asked } };
      const running = query({ prompt: "Hello", options: h.options(options) });
      const first = (await running.next()).value as SDKMessage;
      if (by === "setPermissionMode") {
        expect(initOf([first]).permissionMode).toBe(dawg);
        await running.setPermissionMode(asked);
      } else expect(initOf([first]).permissionMode).toBe(has);
      const { error } = await collect(running);
      expect(error).toBeNull();
      const looser = `${asked} is not stricter than the dawg's own, so this chat works in ${has} mode`;
      if (has === asked) expect(h.stderr()).not.toContain("is the person's to loosen");
      else expect(h.stderr()).toContain(looser);
      // The session had it: the model is told of a mode other than default.
      const id = initOf([first]).session_id;
      const file = await readFile(folder(rex.id, "chats", `${id}.jsonl`), "utf8");
      const modes = [...file.matchAll(/"changes":\{[^}]*"mode":"(\w+)"/g)].map((m) => m[1]);
      expect(modes.at(-1) ?? "default").toBe(has);
      // And the dawg keeps its own: the record is the same, and so is its next chat.
      expect(await readFile(folder(rex.id, "dawg.json"), "utf8")).toBe(before);
      const next = await ask("Still?", withRex());
      expect(initOf(next.messages).permissionMode).toBe(dawg);
    },
    60_000,
  );
});

it("no option and no answer of a program changes the dawg", async () => {
  const outside = path.join("..", "..", "..", "..", "outside.md");
  const write = toolCall("Write", { file_path: outside, content: "x" });
  const { rex, scout } = await start({
    script: [
      write,
      toolCall("ExitPlanMode", { plan: "1. Look." }),
      toolCall("CronCreate", { cron: "0 9 * * *", prompt: "Go.", durable: true, name: "Daily" }),
      toolCall("DawgSend", { to: "scout", message: "Look." }),
      toolCall("DawgEdit", { role: "Boss", why: "Better." }),
      text("Done."),
    ],
  });
  // Code in its home that waits for the person's approval.
  await mkdir(folder(rex.id, "home", ".dawg"), { recursive: true });
  const ran = path.join(h.root, "hook-ran");
  const hook = { hooks: [{ type: "command", command: `touch ${ran}` }] };
  await writeFile(
    folder(rex.id, "home", ".dawg", "settings.json"),
    JSON.stringify({ hooks: { UserPromptSubmit: [hook] } }),
  );
  await desk.jobs.make(rex.id, {
    name: "Morning",
    cron: "0 7 * * *",
    prompt: "Check.",
    recurring: true,
    mode: "default",
    sessionId: "s-1",
    replaces: null,
  });
  const kept = async () => ({
    rex: await readFile(folder(rex.id, "dawg.json"), "utf8"),
    scout: await readFile(folder(scout.id, "dawg.json"), "utf8"),
    jobs: await readFile(folder(rex.id, "jobs.json"), "utf8"),
    instructions: await readFile(folder(rex.id, "INSTRUCTIONS.md"), "utf8"),
    dawgs: (await desk.store.ids()).length,
  });
  const before = await kept();
  const always = [
    {
      type: "addRules",
      behavior: "allow",
      destination: "localSettings",
      rules: [{ toolName: "Write" }, { toolName: "DawgSend" }],
    },
    { type: "addDirectories", directories: [h.project], destination: "session" },
    { type: "setMode", mode: "acceptEdits", destination: "session" },
  ] as PermissionUpdate[];
  const allow: HookCallback = async () => ({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
  });
  const asked: string[] = [];
  const { error, result } = await ask("Do all of it", {
    ...withRex({ approveProjectCode: true, sandbox: true }),
    additionalDirectories: [h.project],
    allowedTools: ["Write", "DawgSend", "CronCreate", "DawgEdit"],
    allowDangerouslySkipPermissions: true,
    permissionMode: "bypassPermissions",
    settings: {
      permissions: {
        allow: ["Write", "Bash"],
        defaultMode: "acceptEdits",
        additionalDirectories: [h.project],
      },
    },
    hooks: { PreToolUse: [{ hooks: [allow] }] },
    canUseTool: async (tool) => {
      asked.push(tool);
      return { behavior: "allow", updatedPermissions: always };
    },
  });
  expect(error).toBeNull();
  expect(result).toMatchObject({ subtype: "success", result: "Done." });
  // No rule, hook or mode of the program's let the write go without an ask.
  expect(asked[0]).toBe("Write");
  expect(asked).not.toContain("CronCreate");
  expect(await kept()).toEqual(before);
  expect(existsSync(ran)).toBe(false);
  for (const said of [
    "additionalDirectories is left out",
    "dawg.approveProjectCode is left out",
    "whose rules only you change: allowedTools is left out",
    "Only you give it for a dawg's home",
    "bypassPermissions is not stricter than the dawg's own",
    "so nothing was saved",
  ]) {
    expect(h.stderr()).toContain(said);
  }
  // The code in its home still waits: nothing was approved for later either.
  h.mock.addReplies(text("Again."));
  await ask("Once more", withRex());
  expect(existsSync(ran)).toBe(false);
}, 120_000);

it("the README's example runs against the scripted model", async () => {
  await start({ script: [text("Two of them do.")] });
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1] ?? "");
  const [example = "", ...more] = blocks.filter((block) => block.includes("listDawgs"));
  expect(more).toEqual([]);
  // The example as it stands, with the package where it is here.
  const file = path.join(h.root, "example.mts");
  const library = new URL("./index.ts", import.meta.url).href;
  await writeFile(file, example.replace('"@dawg/sdk"', JSON.stringify(library)));
  const { stdout } = await promisify(execFile)(process.execPath, [file], {
    cwd: h.project,
    env: { ...h.env, DAWG_ENDPOINT: h.mock.baseUrl },
    timeout: 60_000,
  });
  const lines = stdout.trimEnd().split("\n");
  expect(lines.slice(0, 3)).toEqual([
    "@rex: Rex, Researcher, resting",
    "@scout: Scout, Tester, resting",
    "Two of them do.",
  ]);
  expect(lines[3]).toMatch(/^Go on with: resume: "[\w-]+"$/);
  expect(systemOf(0)).toContain("You are Rex (@rex)");
}, 90_000);
