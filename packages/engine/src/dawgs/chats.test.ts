/**
 * Phase 6, milestone 2: a chat with a dawg, whole, against the scripted model: it keeps its home
 * and its memory, comes back after a restart with the same bytes, carries what it learned to the
 * next chat and to no other dawg, and goes on after it is shortened.
 */
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxHost } from "../sandbox/runtime.ts";
import {
  type Body,
  type ChatHarness,
  MAIN,
  NEW,
  say,
  startChats,
  startOf,
  systemOf,
  toolsOf,
} from "./__fixtures__/chats.ts";
import { DAWG_CORE } from "./core.ts";

const sandboxRuns = new SandboxHost().availability().available;

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

describe("a chat with a dawg", () => {
  it("keeps its home and memory, and is back after a restart with the same bytes", async () => {
    h = await startChats();
    const id = await h.make();
    await h.engine.dawgs.store.setInstructions(id, "Answer in French.");
    await writeFile(path.join(h.storeRoot, "dawgs", "ABOUT.md"), "I am Ada. I hate jargon.\n");
    // Its file tools write only in its sandbox (milestone 3): where it cannot run, the person
    // writes the same files before the chat opens, and what this checks of the rest holds.
    const index = h.of(id, "memory", "MEMORY.md");
    if (!sandboxRuns) {
      await mkdir(h.of(id, "home"), { recursive: true });
      await mkdir(h.of(id, "memory"), { recursive: true });
      await writeFile(h.of(id, "home", "notes.md"), "Batteries.\n");
      await writeFile(index, "- Ada likes short answers\n");
    }
    const chat = await h.engine.chats.open(id, MAIN);
    // Changed before anything was said, so the chat has it.
    await h.engine.dawgs.store.update(id, { mode: "acceptEdits" });
    const calls = sandboxRuns
      ? [
          toolCall("Write", { file_path: "notes.md", content: "Batteries.\n" }),
          toolCall("Write", { file_path: index, content: "- Ada likes short answers\n" }),
          toolCall("Read", { file_path: index }),
        ]
      : [];
    h.mock.addReplies(...calls, text("Noted."), text("Encore."));
    await chat.run(say("Remember that I like short answers"));
    expect(await readFile(h.of(id, "home", "notes.md"), "utf8")).toBe("Batteries.\n");
    expect(await readFile(index, "utf8")).toContain("short answers");
    await chat.run(say("Go on"));

    const first = h.bodies()[0];
    expect(systemOf(first).startsWith(DAWG_CORE)).toBe(true);
    for (const own of ["You are Rex (@rex)", "Answer in French.", "I am Ada.", chat.cwd]) {
      expect(systemOf(first)).toContain(own);
    }
    const before = JSON.stringify(chat.requestMessages());
    await h.engine.close();

    const again = h.newEngine();
    // Meanwhile the person changed what the prompt is made from.
    await again.dawgs.store.setInstructions(id, "Answer in German.");
    await again.dawgs.store.update(id, { tools: ["Read"], role: "Writer" });
    const back = await again.chats.open(id, MAIN);
    expect(back.id).toBe(chat.id);
    expect(back.summary()).toMatchObject({ dawg: { id, main: true }, cwd: h.of(id, "home") });
    expect(JSON.stringify(back.requestMessages())).toBe(before);
    h.mock.addReplies(text("Bonjour."));
    await back.run(say("Are you there?"));
    const all = h.bodies();
    expect(all).toHaveLength(3 + calls.length);
    for (const body of all) expect(startOf(body)).toBe(startOf(first));
    // Each request goes on from the one before, across the restart too.
    for (let i = 1; i < all.length; i += 1) {
      const earlier = all[i - 1]?.messages ?? [];
      const same = all[i]?.messages.slice(0, earlier.length);
      expect(JSON.stringify(same)).toBe(JSON.stringify(earlier));
    }
    // Its own writing was no news to it.
    expect(JSON.stringify(all.at(-1)?.messages)).not.toContain("changed outside");
    h.mock.assertDone();
  });

  it("carries a fact to the next chat, and to no other dawg", async () => {
    h = await startChats();
    const rex = await h.make();
    const scout = await h.make({ name: "Scout" });
    const main = await h.engine.chats.open(rex, MAIN);
    const index = h.of(rex, "memory", "MEMORY.md");
    h.mock.addReplies(
      // Its own note where its file tools can write (milestone 3); else the person's, after.
      ...(sandboxRuns
        ? [toolCall("Write", { file_path: index, content: "- The launch is on 3 May\n" })]
        : []),
      text("Noted."),
      text("3 May."),
      text("I do not know."),
      text("Right."),
      text("Yes."),
    );
    await main.run(say("The launch is on 3 May"));
    if (!sandboxRuns) await writeFile(index, "- The launch is on 3 May\n");
    const next = await h.engine.chats.open(rex, NEW);
    expect(next.id).not.toBe(main.id);
    await next.run(say("When is it?"));
    await (await h.engine.chats.open(scout, MAIN)).run(say("When is it?"));
    // Its own write is one more request in the first chat.
    const [first, ...rest] = h.bodies();
    const [inNext, inOther] = rest.slice(sandboxRuns ? 1 : 0);
    expect(systemOf(first)).toContain("you have noted nothing yet");
    expect(systemOf(inNext)).toContain("The launch is on 3 May");
    expect(systemOf(inOther)).not.toContain("3 May");

    // A chat already going hears that its memory changed, once, and its start stays.
    await writeFile(index, "- The launch is on 4 May\n");
    await main.run(say("Any news?"));
    await main.run(say("And now?"));
    const last = JSON.stringify(h.bodies().at(-1)?.messages);
    expect(last.match(/changed outside this conversation/g)).toHaveLength(1);
    expect(startOf(h.bodies().at(-1))).toBe(startOf(first));
  });

  // A dawg's commands run only in its sandbox (milestone 3): with none here, they cannot run.
  it.skipIf(!sandboxRuns)(
    "hears no news of what it wrote in its memory with a command",
    async () => {
      h = await startChats([], { engine: { capabilities: {} } });
      const id = await h.make();
      const chat = await h.engine.chats.open(id, MAIN);
      const index = h.of(id, "memory", "MEMORY.md");
      h.mock.addReplies(
        toolCall("Bash", {
          command: `printf -- '- Ada likes tea\\n' >> '${index}'`,
          description: "Note",
        }),
        text("Noted."),
        text("Ok."),
      );
      // Its memory is its own, as its home is: its command writes there without asking.
      await chat.run(say("Remember I like tea"));
      await chat.run(say("Go on"));
      expect(await readFile(index, "utf8")).toBe("- Ada likes tea\n");
      expect(h.events.filter((e) => e.event === "permission.requested")).toEqual([]);
      expect(JSON.stringify(h.bodies().at(-1)?.messages)).not.toContain("changed outside");
    },
  );

  it("reads no memory but its own in what it starts", async () => {
    h = await startChats([
      toolCall("Agent", {
        subagent_type: "scribe",
        description: "Note",
        prompt: "Keep a note",
        run_in_background: false,
      }),
      text("Kept."),
      text("Done."),
    ]);
    // The person's agent keeps a memory of its own, which their coding sessions share.
    const shared = path.join(h.storeRoot, "agent-memory", "scribe");
    await mkdir(shared, { recursive: true });
    await writeFile(path.join(shared, "MEMORY.md"), "- from a coding session\n");
    await mkdir(path.join(h.home, ".dawg", "agents"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "agents", "scribe.md"),
      "---\nname: scribe\ndescription: Keeps notes\nmemory: user\n---\nYou keep notes.\n",
    );
    const chat = await h.engine.chats.open(await h.make(), MAIN);
    await chat.run(say("Note it"));
    const child = JSON.stringify(h.bodies()[1]);
    expect(child).toContain("You keep notes.");
    expect(child).toContain("Keep a note");
    expect(child).not.toContain("from a coding session");
    expect(child).not.toContain(shared);
    expect(await readdir(shared)).toEqual(["MEMORY.md"]);
  });

  it("shares the start of its prompt with every dawg that has its tools", async () => {
    h = await startChats([text("Hi."), text("Hi."), text("Hi.")]);
    await mkdir(path.join(h.home, ".claude", "skills", "greet"), { recursive: true });
    await writeFile(
      path.join(h.home, ".claude", "skills", "greet", "SKILL.md"),
      "---\nname: greet\ndescription: Say hello\n---\nHello.\n",
    );
    const rex = await h.make();
    const scout = await h.make({ name: "Scout", instructions: "Be quick.", role: "Writer" });
    const max = await h.make({ name: "Max", tools: ["Grep"], skills: [] });
    for (const id of [rex, scout, max]) {
      await (await h.engine.chats.open(id, MAIN)).run(say("Hello"));
    }
    const [one, two, three] = h.bodies();
    expect(JSON.stringify(one?.tools)).toBe(JSON.stringify(two?.tools));
    const own = (body: Body | undefined) => systemOf(body).indexOf("# Who you are");
    expect(own(one)).toBeGreaterThan(DAWG_CORE.length);
    expect(systemOf(one).slice(0, own(one))).toBe(systemOf(two).slice(0, own(two)));
    expect(systemOf(one).slice(0, own(one))).toContain("greet: Say hello");
    // A list only takes away, and never what a memory needs. Milestone 9: nor a proposal.
    expect(toolsOf(three)).toEqual(["Read", "Write", "Edit", "Grep", "DawgCreate", "DawgEdit"]);
    expect(toolsOf(one)).toEqual(expect.arrayContaining(["Bash", "Agent", "Skill"]));
    expect(systemOf(three)).not.toContain("greet: Say hello");
  });

  it("leaves out the person's coding instructions, and reads a repository's when it works there", async () => {
    h = await startChats([
      toolCall("Read", { file_path: "repo/src/a.ts" }),
      toolCall("Agent", { subagent_type: "general-purpose", description: "x", prompt: "Look" }),
      text("Found it."),
      text("Done."),
    ]);
    await mkdir(path.join(h.home, ".claude"), { recursive: true });
    await writeFile(path.join(h.home, ".claude", "CLAUDE.md"), "Use tabs everywhere.\n");
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await mkdir(path.join(chat.cwd, "repo", "src"), { recursive: true });
    await writeFile(path.join(chat.cwd, "repo", "CLAUDE.md"), "Small functions.\n");
    await writeFile(path.join(chat.cwd, "repo", "src", "a.ts"), "export {};\n");
    await chat.run(say("Look at the repository"));
    const all = JSON.stringify(h.bodies());
    expect(all).not.toContain("Use tabs everywhere");
    expect(systemOf(h.bodies()[0])).not.toContain("Small functions");
    // Read in its sandbox (milestone 3), with the file it read; where the sandbox cannot run,
    // neither is read.
    const later = JSON.stringify(h.bodies()[1]?.messages);
    if (sandboxRuns) expect(later).toContain("Small functions.");
    else expect(later).not.toContain("Small functions.");
    h.mock.assertDone();
  });
});

describe("a chat that is shortened", () => {
  it("puts its summary in the log, goes on, and starts again from its dawg as it is now", async () => {
    h = await startChats([text("Yes."), text("## Goal\nSort the notes."), text("Still here.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Sort my notes"));
    await chat.rename("Sorting notes");
    await h.engine.dawgs.store.setInstructions(id, "Answer in German.");
    await h.engine.dawgs.store.update(id, { tools: ["Read", "Write", "Edit", "Grep"] });
    await writeFile(h.of(id, "memory", "MEMORY.md"), "- Ada sorts by date\n");
    expect((await chat.compact()).outcome).toBe("completed");

    const [day] = await readdir(h.of(id, "memory", "log"));
    expect(day).toMatch(/^2026-11-20\.md$/);
    const log = await readFile(h.of(id, "memory", "log", day ?? ""), "utf8");
    expect(log).toMatch(/^# \d\d:\d\d Sorting notes\n\n## Goal\nSort the notes\.\n\n$/);

    await chat.run(say("Are you there?"));
    const [before, , after] = h.bodies();
    expect(startOf(after)).not.toBe(startOf(before));
    expect(systemOf(after)).toContain("Answer in German.");
    expect(systemOf(after)).toContain("Ada sorts by date");
    expect(systemOf(after)).not.toContain("Sort the notes.");
    expect(toolsOf(after)).toEqual(["Read", "Write", "Edit", "Grep", "DawgCreate", "DawgEdit"]);
    expect(JSON.stringify(after?.messages)).not.toContain("changed outside");

    // The new start is the one that lasts.
    await h.engine.close();
    await h
      .newEngine()
      .chats.open(id, MAIN)
      .then(async (back) => {
        h.mock.addReplies(text("Yes."));
        await back.run(say("And now?"));
      });
    expect(startOf(h.bodies().at(-1))).toBe(startOf(after));
  });

  it("goes on when the log cannot be written", async () => {
    h = await startChats([text("Yes."), text("A summary."), text("Still here.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Sort my notes"));
    const elsewhere = path.join(h.root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, h.of(id, "memory", "log"));
    expect((await chat.compact()).outcome).toBe("completed");
    expect(await readdir(elsewhere)).toEqual([]);
    await chat.run(say("Are you there?"));
    h.mock.assertDone();
  });
});

describe("a chat's start", () => {
  it("is made again after an update of Dawg Code, whose tools are no longer the old ones", async () => {
    h = await startChats([text("Yes."), text("Yes.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Hello"));
    await h.engine.close();
    const file = h.of(id, "chats", chat.id, "chat.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    const old = { ...state.start, texts: "older", system: "You are an old dawg.", own: 4 };
    await writeFile(file, JSON.stringify({ ...state, start: old }));
    const back = await h.newEngine().chats.open(id, MAIN);
    await back.run(say("Hello again"));
    expect(startOf(h.bodies()[1])).toBe(startOf(h.bodies()[0]));
  });

  it.each([
    ["missing", null],
    ["no JSON", "{"],
    ["not what Dawg Code writes", JSON.stringify({ v: 1, start: { system: 7 } })],
    ["newer", JSON.stringify({ v: 2 })],
  ])("is made again when its file is %s", async (_what, content) => {
    h = await startChats([text("Yes."), text("Yes.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Hello"));
    await h.engine.close();
    const file = h.of(id, "chats", chat.id, "chat.json");
    if (content === null) await rm(file);
    else await writeFile(file, content);
    const back = await h.newEngine().chats.open(id, MAIN);
    await back.run(say("Hello again"));
    expect(startOf(h.bodies()[1])).toBe(startOf(h.bodies()[0]));
  });

  it("follows a data folder that was moved, and says so once", async () => {
    h = await startChats([text("Yes."), text("Yes."), text("Yes.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Hello"));
    await h.engine.close();
    const moved = path.join(h.root, "moved");
    await rename(h.storeRoot, moved);
    const back = await h.newEngine({ storeRoot: moved }).chats.open(id, MAIN);
    expect(back.cwd).toBe(path.join(moved, "dawgs", id, "home"));
    await back.run(say("Where are you?"));
    await back.run(say("And now?"));
    const last = h.bodies().at(-1);
    expect(systemOf(last)).toContain(back.cwd);
    expect(systemOf(last)).not.toContain(h.storeRoot);
    expect(JSON.stringify(last?.messages).match(/Your folder was moved/g)).toHaveLength(1);
  });
});
