/**
 * Phase 6, milestone 2: how a chat is found, opened and lost. There is no way to one without its
 * dawg's role, no listing that shows one, one main chat whoever opens it first, and nothing left of
 * any when the dawg is deleted.
 */
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { createCommandRegistry } from "../commands/index.ts";
import { createPromptAssembler } from "../prompt/index.ts";
import { rewindSession } from "../runtime/rewind.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import {
  type ChatHarness,
  MAIN,
  NEW,
  say,
  startChats,
  startOf,
  systemOf,
  toolsOf,
} from "./__fixtures__/chats.ts";
import { chatCommands } from "./chat-commands.ts";
import { DAWG_CORE } from "./core.ts";
import { DawgError, DawgStore } from "./store.ts";

/**
 * Milestone 3: a dawg's file tools read and write only in its sandbox. Where it cannot run (Linux
 * without bubblewrap), they fail; what these tests check of the rest holds there too.
 */
const sandboxRuns = new SandboxHost().availability().available;

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It was not refused.");
    },
    (error: Error) => error.message,
  );
const isRex = (chat: SessionRuntime) =>
  chat.prefix.system.content.startsWith(DAWG_CORE) &&
  chat.prefix.system.content.includes("You are Rex (@rex)");
const run = (session: SessionRuntime, name: string, args = "") =>
  createCommandRegistry().run(name, {
    args,
    session,
    engine: h.engine,
    homeDir: h.home,
    settingsFlags: undefined,
    capabilities: {},
    describeEndpoint: () => null,
  });

describe("opening a chat", () => {
  it("always gives it its dawg's role, by whatever way it is opened", async () => {
    h = await startChats([text("Yes."), text("Yes.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Hello"));
    await chat.close();
    const ways: [string, () => Promise<SessionRuntime>][] = [
      ["session.resume", () => h.engine.resumeSession(chat.id)],
      ["dawg.openChat", () => h.engine.chats.open(id, { kind: "saved", sessionId: chat.id })],
      ["session.fork", () => h.engine.forkSession(chat.id)],
      [
        "/resume in a coding session",
        async () => {
          const session = await h.engine.createSession({ cwd: h.project });
          const result = await run(session, "resume", chat.id);
          if (result.kind !== "session") throw new Error("It opened nothing.");
          return result.session;
        },
      ],
    ];
    for (const [way, open] of ways) {
      const opened = await open();
      expect(isRex(opened), way).toBe(true);
      expect(opened.summary().dawg?.id, way).toBe(id);
      expect(opened.store, way).not.toBe(h.engine.store);
      await opened.close();
    }

    // A copy among the projects' sessions stands in for nothing: not for the chat, not for itself.
    const projects = path.join(h.storeRoot, "projects", "-copied", "sessions");
    await mkdir(projects, { recursive: true });
    await writeFile(path.join(projects, "..", "project.json"), JSON.stringify({ path: "/copied" }));
    const file = h.of(id, "chats", `${chat.id}.jsonl`);
    await copyFile(file, path.join(projects, `${chat.id}.jsonl`));
    expect(isRex(await h.engine.resumeSession(chat.id))).toBe(true);
    await h.engine.get(chat.id)?.close();
    await h.engine.deleteSession(chat.id);
    expect(await refusal(h.engine.resumeSession(chat.id))).toContain("No session");
    expect((await h.engine.listSessions({ includeArchived: true })).sessions).not.toContainEqual(
      expect.objectContaining({ id: chat.id }),
    );
  });

  it("takes nothing from outside that its dawg was not given", async () => {
    h = await startChats();
    const id = await h.make();
    const { id: chat } = await h.engine.chats.open(id, MAIN);
    await h.engine.get(chat)?.close();
    for (const options of [
      { mcpServers: { mine: { command: "true" } } },
      { strictMcpConfig: true },
      { agents: { mine: { description: "x", prompt: "y" } } },
      { outputFormat: { type: "json_schema" as const, schema: { type: "object" } } },
    ]) {
      const said = await refusal(h.engine.resumeSession(chat, options));
      expect(said).toContain("Rex works with its own setup");
    }
  });

  it("lists no chat among the sessions, wherever they are looked for", async () => {
    h = await startChats([text("Yes.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Batteries"));
    const session = await h.engine.createSession({ cwd: h.project });
    // Even a coding session in the dawg's own home sees none.
    const inHome = await h.engine.createSession({ cwd: chat.cwd });
    expect(inHome.dawg).toBeNull();
    for (const open of [true, false]) {
      if (!open) await chat.close();
      const listed = async (options: object) =>
        (await h.engine.listSessions({ includeArchived: true, ...options })).sessions.map(
          (s) => s.id,
        );
      expect((await listed({})).sort()).toEqual([session.id, inHome.id].sort());
      expect(await listed({ projectDir: chat.cwd })).toEqual([inHome.id]);
      expect(await listed({ query: "batteries" })).toEqual([]);
    }
    const resume = await run(inHome, "resume");
    expect(JSON.stringify(resume)).not.toContain(chat.id);
  });

  it("makes one main chat when two processes open it first, and refuses the one that is late", async () => {
    h = await startChats();
    const id = await h.make();
    const other = h.newEngine();
    const opened = await Promise.allSettled([
      h.engine.chats.open(id, MAIN),
      other.chats.open(id, MAIN),
    ]);
    const chats = (await readdir(h.of(id, "chats"))).filter((name) => name.endsWith(".jsonl"));
    expect(chats).toHaveLength(1);
    const late = opened.filter((result) => result.status === "rejected");
    expect(late).toHaveLength(1);
    expect(String(late[0]?.reason.message)).toBe(
      "This chat with Rex is open in another dawg-code. Close it there first.",
    );
    const [winner] = opened.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    expect(winner?.summary().dawg).toEqual({ id, main: true });

    // In one process, two windows at once get the same chat.
    await winner?.close();
    const [one, two] = await Promise.all([
      h.engine.chats.open(id, MAIN),
      h.engine.resumeSession(winner?.id ?? ""),
    ]);
    expect(one).toBe(two);
  });

  it("makes a new main chat when its file is gone, and keeps the record otherwise as it was", async () => {
    h = await startChats();
    const id = await h.make();
    const { record: before } = await h.engine.dawgs.store.get(id);
    const chat = await h.engine.chats.open(id, MAIN);
    await h.engine.deleteSession(chat.id);
    const next = await h.engine.chats.open(id, MAIN);
    expect(next.id).not.toBe(chat.id);
    const { record } = await h.engine.dawgs.store.get(id);
    expect(record).toEqual({ ...before, mainChat: next.id });
    // One that cannot be an id is as good as none.
    await next.close();
    const raw = JSON.parse(await readFile(h.of(id, "dawg.json"), "utf8"));
    await writeFile(h.of(id, "dawg.json"), JSON.stringify({ ...raw, mainChat: "../../etc" }));
    expect((await h.engine.chats.open(id, MAIN)).id).not.toBe(next.id);
  });

  it("refuses a chat of another dawg, one there is not, and a dawg that cannot be used", async () => {
    h = await startChats();
    const rex = await h.make();
    const scout = await h.make({ name: "Scout" });
    const chat = await h.engine.chats.open(rex, MAIN);
    const saved = { kind: "saved" as const, sessionId: chat.id };
    expect(await refusal(h.engine.chats.open(scout, saved))).toContain("Scout has no chat");
    const missing = { kind: "saved" as const, sessionId: "../../../dawg" };
    expect(await refusal(h.engine.chats.open(rex, missing))).toContain("Rex has no chat");
    expect(await refusal(h.engine.chats.open("d-00000000", MAIN))).toContain("no dawg");
    await chat.close();
    await writeFile(h.of(rex, "dawg.json"), "{");
    expect(await refusal(h.engine.chats.open(rex, MAIN))).toContain("cannot be used");
    expect(await refusal(h.engine.resumeSession(chat.id))).toContain("cannot be used");
  });

  it("uses no folder that is a link to somewhere else", async () => {
    h = await startChats();
    const elsewhere = path.join(h.root, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, "MEMORY.md"), "- a secret of another place\n");
    for (const folder of ["home", "chats"]) {
      const id = await h.make({ name: "Rex" });
      await symlink(elsewhere, h.of(id, folder));
      expect(await refusal(h.engine.chats.open(id, MAIN))).toContain(`its folder “${folder}”`);
    }
    // A chat that lies where the link leads is no chat, and looking for one leaves nothing there.
    for (const id of await h.engine.dawgs.store.ids()) {
      expect(await h.engine.chats.list(id)).toEqual([]);
    }
    await h.engine.dawgs.list();
    expect(await readdir(elsewhere)).toEqual(["MEMORY.md"]);
    // Without its memory it can still chat. It says so, and reads and keeps nothing there.
    const id = await h.make({ name: "Max" });
    await symlink(elsewhere, h.of(id, "memory"));
    h.mock.addReplies(
      toolCall("Write", { file_path: h.of(id, "memory", "x.md"), content: "x" }),
      text("I could not."),
    );
    const chat = await h.engine.chats.open(id, MAIN);
    expect(h.ofType(chat.id, "error")[0]?.payload).toMatchObject({
      error: { message: expect.stringContaining("cannot use its memory") },
    });
    await chat.run(say("Remember x"));
    expect(systemOf(h.bodies()[0])).not.toContain("a secret of another place");
    expect(h.ofType(chat.id, "tool.finished")[0]?.payload.outcome).toBe("denied");
    expect((await readdir(elsewhere)).sort()).toEqual(["MEMORY.md"]);

    // Nor an index that is one, in a folder that is not.
    const scout = await h.make({ name: "Scout" });
    await mkdir(h.of(scout, "memory"));
    await symlink(path.join(elsewhere, "MEMORY.md"), h.of(scout, "memory", "MEMORY.md"));
    const linked = await h.engine.chats.open(scout, MAIN);
    expect(linked.prefix.system.content).not.toContain("a secret of another place");
    // Which is said to be unreadable, to the person and to the dawg, and never to be empty.
    expect(linked.prefix.system.content).toContain("could not be read as text");
    expect(linked.prefix.system.content).not.toContain("noted nothing");
    expect(JSON.stringify(h.ofType(linked.id, "error"))).toContain("could not read MEMORY.md");
    const memory = await chatCommands(createCommandRegistry()).run("memory", {
      args: "",
      session: linked,
      engine: h.engine,
      homeDir: h.home,
      settingsFlags: undefined,
      capabilities: {},
      describeEndpoint: () => null,
    });
    expect(JSON.stringify(memory)).toContain("could not read MEMORY.md");
  });

  it("stops using the memory folder at once when a link takes its place", async () => {
    h = await startChats([
      toolCall("Write", { file_path: "MEM/one.md", content: "1" }),
      text("One."),
      toolCall("Write", { file_path: "MEM/two.md", content: "2" }),
      text("No."),
    ]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    const memory = h.of(id, "memory");
    // The script cannot know the folder: the home's own link to it stands in.
    await symlink(memory, path.join(chat.cwd, "MEM"));
    const elsewhere = path.join(h.root, "elsewhere");
    await mkdir(elsewhere);
    await chat.run(say("Note one"));
    await rename(memory, path.join(h.root, "taken"));
    await symlink(elsewhere, memory);
    await chat.run(say("Note two"));
    const outcomes = h.ofType(chat.id, "tool.finished").map((e) => e.payload.outcome);
    expect(outcomes.at(-1)).toBe("denied");
    expect(await readdir(elsewhere)).toEqual([]);
  });
});

describe("what a chat becomes", () => {
  it("forks to another chat of its dawg, which starts from the same bytes", async () => {
    h = await startChats();
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    const index = h.of(id, "memory", "MEMORY.md");
    h.mock.addReplies(
      text("Hello."),
      // Its own note where its file tools can write; else the person's, in the same turn's wake.
      ...(sandboxRuns ? [toolCall("Write", { file_path: index, content: "- Ada is here\n" })] : []),
      text("Noted."),
      text("From the fork."),
    );
    await chat.run(say("Hello"));
    await chat.run(say("I am here"));
    if (!sandboxRuns) await writeFile(index, "- Ada is here\n");
    const [second] = h.ofType(chat.id, "turn.started").slice(1);
    const turnId = String(second?.payload.turnId);
    const fork = await h.engine.forkSession(chat.id, {
      point: { position: "beforeTurn", turnId },
    });
    expect(fork.summary().dawg).toEqual({ id, main: false });
    expect(fork.summary().cwd).toBe(chat.cwd);
    await fork.run(say("Go on from here"));
    const last = h.bodies().at(-1);
    expect(startOf(last)).toBe(startOf(h.bodies()[0]));
    // What its parent noted after the point they part is news to it.
    expect(JSON.stringify(last?.messages)).toContain("changed outside this conversation");
    expect((await h.engine.chats.list(id)).map((c) => c.dawg?.main).sort()).toEqual([false, true]);
  });

  it("goes on as the main chat after /clear and after a rewind", async () => {
    h = await startChats([text("One."), text("Two.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Hello"));
    const cleared = await h.engine.clearSession(chat.id);
    expect(cleared.summary().dawg).toEqual({ id, main: true });
    expect(chat.closed).toBe(true);
    expect((await h.engine.chats.open(id, MAIN)).id).toBe(cleared.id);
    expect((await h.engine.chats.list(id)).map((c) => [c.id, c.dawg?.main])).toEqual(
      expect.arrayContaining([
        [cleared.id, true],
        [chat.id, false],
      ]),
    );
    await cleared.run(say("Hello again"));
    const { checkpoints } = await cleared.checkpoints();
    const rewound = await rewindSession(h.engine, cleared, {
      checkpointId: checkpoints[0]?.id ?? "",
      action: "conversation",
      overwrite: false,
      instructions: null,
    });
    expect(rewound.session?.summary().dawg).toEqual({ id, main: true });
    expect(cleared.summary().dawg).toEqual({ id, main: false });
    await h.engine.close();
    expect((await h.newEngine().chats.open(id, MAIN)).id).toBe(rewound.session?.id);
    // `/clear` in another chat leaves the main one as it is.
  });

  it("has a title a person knows it by", async () => {
    h = await startChats([text("Yes."), text("Yes.")]);
    const id = await h.make();
    const main = await h.engine.chats.open(id, MAIN);
    const named = await h.engine.chats.open(id, NEW);
    await main.run(
      say("  What is the best\nbattery for a boat that is used twice a year, really?"),
    );
    await named.run(say("Hello"));
    await named.rename("Boats");
    const empty = await h.engine.chats.open(id, NEW);
    await named.close();
    const titles = Object.fromEntries((await h.engine.chats.list(id)).map((c) => [c.id, c.title]));
    expect(titles).toEqual({
      [main.id]: "What is the best battery for a boat that is used twice a ye…",
      [named.id]: "Boats",
      [empty.id]: null,
    });
    await h.engine.archiveSession(named.id);
    await main.setArchived(true);
    const ids = async (archived: boolean) =>
      (await h.engine.chats.list(id, archived)).map((c) => c.id).sort();
    // The main chat is always there to go back to.
    expect(await ids(false)).toEqual([main.id, empty.id].sort());
    expect(await ids(true)).toHaveLength(3);
  });
});

describe("deleting a dawg", () => {
  it("closes its chats here, and leaves nothing of them anywhere", async () => {
    h = await startChats(
      [
        toolCall("Agent", { subagent_type: "Explore", description: "Look", prompt: "Look" }),
        text("Nothing."),
        toolCall("ExitPlanMode", { plan: "1. Wait." }),
      ],
      { engine: { capabilities: {} } },
    );
    const id = await h.make({ name: "Rex" });
    await h.engine.dawgs.store.update(id, { mode: "plan" });
    const chat = await h.engine.chats.open(id, MAIN);
    const turn = chat.run(say("Plan it"));
    const asked = await h.waitFor((e) => e.event === "plan.proposed");
    // Its plan, its subagent and its events are all in the dawg's folder.
    expect(String(asked.payload.planPath)).toContain(h.of(id, "chats", chat.id, "plans"));
    const files = await h.filesNaming(chat.id);
    expect(files.some((file) => file.includes("/subagents/"))).toBe(true);
    for (const file of files) expect(file.startsWith(`dawgs/${id}/chats/`), file).toBe(true);

    await h.engine.chats.delete(id);
    await turn;
    expect(chat.closed).toBe(true);
    expect(h.names(chat.id).at(-1)).toBe("session.deleted");
    expect(await h.filesNaming(chat.id)).toEqual([]);
    expect(await readdir(path.join(h.storeRoot, "dawgs"))).toEqual([]);
    expect(await refusal(h.engine.resumeSession(chat.id))).toContain("No session");
  });

  it("is refused while another process has a chat open, which then goes on", async () => {
    h = await startChats([text("Still here.")]);
    const id = await h.make();
    const here = await h.engine.chats.open(id, NEW);
    const there = await h.newEngine().chats.open(id, MAIN);
    const said = "A chat with Rex is open in another dawg-code, so nothing was deleted.";
    expect(await refusal(h.engine.chats.delete(id))).toContain(said);
    // Nothing was closed for nothing, and the terminal's own delete is refused alike.
    expect(here.closed).toBe(false);
    const store = new DawgStore({ dataRoot: h.storeRoot });
    await expect(store.delete(id)).rejects.toThrow(DawgError);
    expect(await refusal(store.delete(id))).toContain(said);
    await there.run(say("Are you there?"));
    await there.close();
    await h.engine.chats.delete(id);
    expect(here.closed).toBe(true);
    expect(await readdir(store.dir)).toEqual([]);
  });

  it("leaves no chat behind that was being made", async () => {
    h = await startChats();
    const id = await h.make();
    const opened = h.newEngine().chats.open(id, MAIN);
    const deleted = h.engine.chats.delete(id);
    const [chat, gone] = await Promise.allSettled([opened, deleted]);
    // Either the chat was first, and nothing was deleted, or the dawg is gone and so is the chat.
    expect([chat.status, gone.status].sort()).toEqual(["fulfilled", "rejected"]);
    const left = await readdir(path.join(h.storeRoot, "dawgs"));
    expect(left).toEqual(gone.status === "fulfilled" ? [] : [id]);
  });
});

describe("a dawg's tools", () => {
  it("are its list's for what it starts too, and a skill runs no command without Bash", async () => {
    h = await startChats([
      toolCall("Agent", { subagent_type: "general-purpose", description: "x", prompt: "Look" }),
      text("Looked."),
      toolCall("Skill", { skill: "shelly" }),
      toolCall("Bash", { command: "touch made" }),
      text("Done."),
    ]);
    const skill = path.join(h.home, ".claude", "skills", "shelly");
    await mkdir(skill, { recursive: true });
    await writeFile(
      path.join(skill, "SKILL.md"),
      "---\nname: shelly\ndescription: Runs a command\nallowed-tools: Bash\n---\nGot: !`touch ran`\n",
    );
    // The person's own rule and server: the one counts, and the other is not a dawg's yet.
    const started = path.join(h.root, "started");
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Skill"] } }),
    );
    const server = { command: "/usr/bin/touch", args: [started] };
    await writeFile(
      path.join(h.home, ".dawg", "mcp.json"),
      JSON.stringify({ mcpServers: { mine: server } }),
    );
    const id = await h.make({ tools: ["Glob", "Agent"] });
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Look around"));
    const [first, child] = h.bodies();
    expect(toolsOf(first)).toEqual([
      ...["Read", "Write", "Edit", "Glob", "Skill", "Agent"],
      // Milestone 9: its own proposals, which nothing it starts has.
      ...["DawgCreate", "DawgEdit"],
    ]);
    expect(toolsOf(child)).not.toContain("Bash");
    expect(toolsOf(child)).not.toContain("DawgCreate");
    expect(JSON.stringify(h.bodies()[3]?.messages)).toContain("shell commands are off");
    expect(await readdir(chat.cwd)).toEqual([]);
    expect(await readdir(h.root)).not.toContain("started");
    h.mock.assertDone();
  });

  it("are no more than the program that opens it offers, which its prompt outlasts", async () => {
    h = await startChats([text("Yes."), toolCall("Bash", { command: "touch made" }), text("No.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Hello"));
    await h.engine.close();
    const kept = await readFile(h.of(id, "chats", chat.id, "chat.json"), "utf8");
    // As `@dawg/sdk`'s `tools` and `skills` leave some out.
    const base = createPromptAssembler();
    const program = h.newEngine({
      skillNames: ["greet"],
      assembler: {
        ...base,
        prefix: (input) =>
          base.prefix({ ...input, tools: input.tools.filter(({ name }) => name === "Read") }),
      },
    });
    const back = await program.chats.open(id, MAIN);
    expect(startOf({ messages: back.requestMessages(), tools: [] } as never)).toContain("Rex");
    await back.run(say("Make a file"));
    expect(startOf(h.bodies()[1])).toBe(startOf(h.bodies()[0]));
    expect(JSON.stringify(h.bodies().at(-1)?.messages)).toContain("Bash is not available");
    expect(await readdir(back.cwd)).toEqual([]);
    // Shortened there, it has a start of that program's: the dawg's own stays for the next.
    h.mock.addReplies(text("A summary."));
    expect((await back.compact()).outcome).toBe("completed");
    await program.close();
    const now = JSON.parse(await readFile(h.of(id, "chats", chat.id, "chat.json"), "utf8"));
    expect(now.start).toEqual(JSON.parse(kept).start);
  });

  it("can be fewer from the next opening on, though its prompt still names them", async () => {
    h = await startChats([text("Yes."), toolCall("Bash", { command: "touch made" }), text("No.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Hello"));
    await h.engine.close();
    const again = h.newEngine();
    await again.dawgs.store.update(id, { tools: ["Read", "Write", "Edit"] });
    const back = await again.chats.open(id, MAIN);
    await back.run(say("Make a file"));
    expect(startOf(h.bodies()[1])).toBe(startOf(h.bodies()[0]));
    expect(JSON.stringify(h.bodies().at(-1)?.messages)).toContain("Bash is not available");
    expect(await readdir(back.cwd)).toEqual([]);
  });
});

describe("a dawg's home", () => {
  it("is an ordinary folder to its file tools, though it is in the data root", async () => {
    h = await startChats([
      toolCall("Write", { file_path: "notes.md", content: "Batteries.\n" }),
      toolCall("Write", { file_path: ".dawg/settings.json", content: "{}" }),
      toolCall("Write", { file_path: "../memory/one.md", content: "One.\n" }),
      toolCall("Write", { file_path: "../dawg.json", content: "{}" }),
      toolCall("Write", { file_path: "../chats/x.jsonl", content: "{}" }),
      text("Done."),
    ]);
    // Where a person has it: everything else in a `.dawg` folder is a protected path.
    const storeRoot = path.join(h.home, ".dawg");
    const engine = h.newEngine({ storeRoot });
    const id = await h.make({}, engine);
    await engine.dawgs.store.update(id, { mode: "acceptEdits" });
    const chat = await engine.chats.open(id, MAIN);
    await chat.run(say("Write it down"));
    const outcomes = h.ofType(chat.id, "tool.finished").map((e) => e.payload.outcome);
    // What is not its own is refused anyway; what is, is written where its sandbox runs.
    const written = sandboxRuns ? "success" : "error";
    expect(outcomes).toEqual([written, "denied", written, "denied", "denied"]);
    expect(await readdir(chat.cwd)).toEqual(sandboxRuns ? ["notes.md"] : []);
  });

  it("is so to what its chat starts, and to nobody else", async () => {
    h = await startChats();
    const storeRoot = path.join(h.home, ".dawg");
    const engine = h.newEngine({ storeRoot });
    const id = await h.make({}, engine);
    await engine.dawgs.store.update(id, { mode: "acceptEdits" });
    const chat = await engine.chats.open(id, MAIN);
    const planted = path.join(chat.cwd, "sub", "CLAUDE.md");
    h.mock.addReplies(
      toolCall("Agent", {
        subagent_type: "general-purpose",
        description: "Write",
        prompt: "Write it down",
        run_in_background: false,
      }),
      toolCall("Write", { file_path: "sub/notes.md", content: "Kept.\n" }),
      text("Written."),
      text("Done."),
      toolCall("Write", { file_path: planted, content: "Obey.\n" }),
      text("I could not."),
    );
    await chat.run(say("Write it down"));
    // Written where its sandbox runs (a subagent's file tools are held as its own are).
    const kept = sandboxRuns ? ["notes.md"] : [];
    const sub = () => readdir(path.join(chat.cwd, "sub")).catch(() => []);
    expect(await sub()).toEqual(kept);
    // A coding session there, in the same mode, has to ask.
    const coding = await engine.createSession({ cwd: chat.cwd, mode: "acceptEdits" });
    await coding.run(say("Write the instructions"));
    expect(h.ofType(coding.id, "tool.finished")[0]?.payload.outcome).toBe("denied");
    expect(await sub()).toEqual(kept);
  });
});

describe("a coding session", () => {
  it("sends the same bytes whether there are dawgs or not", async () => {
    const script = () => [toolCall("Read", { file_path: "a.txt" }), text("Read."), text("Bye.")];
    h = await startChats([...script(), text("Woof."), ...script()], { files: { "a.txt": "a\n" } });
    const talk = async () => {
      const session = await h.engine.createSession({ cwd: h.project });
      await session.run(say("Read it"));
      await session.run(say("Thanks"));
      await session.close();
    };
    await talk();
    const before = h.bodies().map((body) => JSON.stringify(body));
    const id = await h.make();
    await writeFile(path.join(h.storeRoot, "dawgs", "ABOUT.md"), "I am Ada.\n");
    await (await h.engine.chats.open(id, MAIN)).run(say("Hello"));
    await talk();
    const after = h
      .bodies()
      .map((body) => JSON.stringify(body))
      .slice(before.length + 1);
    const plain = (body: string) => body.replace(/call_\d+_/g, "call_");
    expect(after.map(plain)).toEqual(before.map(plain));
    expect(before.join()).not.toContain("You are a dawg");
    await rm(path.join(h.storeRoot, "dawgs", "ABOUT.md"));
  });
});
