/**
 * Phase 6, milestone 5: what a chat changes in its dawg's memory, against the scripted model. Each
 * change, by Write, Edit or a command, is kept beside the memory and said in the chat; undo puts a
 * note back only while it is what the change left; the person's edits are changes of their own;
 * the bounds hold; the dawg is told to tidy a full index once; and its own tools cannot touch the
 * changes kept.
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { DawgMemoryChange, PermissionRequest, RosterEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionRuntime } from "../runtime/session.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { type ChatHarness, MAIN, NEW, say, startChats } from "./__fixtures__/chats.ts";

/**
 * A dawg's commands run only in its sandbox (milestone 3): a test that runs one is skipped where the
 * sandbox cannot run. Whether a command asks first is the sandbox's business: every card says yes.
 */
const sandboxRuns = new SandboxHost().availability().available;

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const FACT = "- 2026-12-15: You want release notes in the past tense.\n";

/** The changes a chat said in its transcript, the latest of each, in the order first said. */
function told(chat: SessionRuntime): DawgMemoryChange[] {
  const latest = new Map<string, DawgMemoryChange>();
  for (const { payload } of h.ofType(chat.id, "memory.changed")) {
    const { change } = payload as unknown as { change: DawgMemoryChange };
    latest.set(change.id, change);
  }
  return [...latest.values()];
}

describe("a chat's changes to memory", () => {
  it.skipIf(!sandboxRuns)(
    "are kept and said, whether Write, Edit or a command made them",
    async () => {
      h = await startChats([], { engine: { capabilities: {} } });
      const id = await h.make();
      const chat = await h.engine.chats.open(id, MAIN);
      yes(chat);
      const memory = h.of(id, "memory");
      h.mock.addReplies(
        toolCall("Write", { file_path: "../memory/MEMORY.md", content: FACT }),
        text("Noted."),
        toolCall("Edit", {
          file_path: path.join(memory, "MEMORY.md"),
          old_string: "past tense",
          new_string: "present tense",
        }),
        text("Changed."),
        toolCall("Bash", {
          command: `printf 'One page.\\n' > '${path.join(memory, "release-notes.md")}'`,
          description: "Note the shape",
        }),
        text("Kept."),
        // The ordinary way past the file tools since confinement: the command's own `>>`.
        toolCall("Bash", {
          command: `printf -- '- You ship on Fridays.\\n' >> '${path.join(memory, "MEMORY.md")}'`,
          description: "Note the day",
        }),
        text("Noted too."),
      );
      await chat.run(say("Release notes in the past tense, please"));
      await chat.run(say("No, the present tense"));
      await chat.run(say("And one page"));
      await chat.run(say("We ship on Fridays"));

      const lines = told(chat).map(({ kind, line, about, note }) => ({ kind, line, about, note }));
      expect(lines).toEqual([
        {
          kind: "added",
          line: "You want release notes in the past tense.",
          about: "line",
          note: "MEMORY.md",
        },
        {
          kind: "changed",
          line: "You want release notes in the present tense.",
          about: "line",
          note: "MEMORY.md",
        },
        { kind: "added", line: "release-notes.md is new", about: "note", note: "release-notes.md" },
        { kind: "added", line: "You ship on Fridays.", about: "line", note: "MEMORY.md" },
      ]);
      for (const change of told(chat)) {
        expect(change.chat?.sessionId).toBe(chat.id);
        expect(change.undone).toBe(false);
        expect(change.cannotUndo).toBeNull();
      }
      // Each under the call that made it, with nothing in it a window could not be sent.
      const events = h.ofType(chat.id, "memory.changed");
      for (const { payload } of events) {
        expect(Object.keys(payload).sort()).toEqual(
          ["change", "dawgId", "sessionId", "seq", "time", "toolCallId", "turnId"].sort(),
        );
        expect(() => structuredClone(payload)).not.toThrow();
      }
      const calls = h.ofType(chat.id, "tool.finished").map((e) => e.payload.toolCallId);
      expect(events.map((e) => e.payload.toolCallId)).toEqual(calls);
      // Kept beside the memory, newest first in the view.
      const view = await h.engine.chats.memory.view(id);
      expect(view.changes.map(({ line }) => line)).toEqual([
        "You ship on Fridays.",
        "release-notes.md is new",
        "You want release notes in the present tense.",
        "You want release notes in the past tense.",
      ]);
      expect(view.index?.name).toBe("MEMORY.md");
      expect(view.notes.map(({ name }) => name)).toEqual(["release-notes.md"]);
      const kept = await readdir(h.of(id, "memory-changes"));
      expect(kept.filter((name) => /^\d+-c-.*\.json$/.test(name))).toHaveLength(4);
      expect(await readdir(memory)).not.toContain("memory-changes");
    },
  );

  it("are undone, put back, and refused once the note changed since", async () => {
    h = await startChats();
    const id = await h.make();
    const index = h.of(id, "memory", "MEMORY.md");
    const { memory } = h.engine.chats;
    // The person's change: undo works the same on a chat's (below, where the sandbox runs).
    const { change: made } = await memory.write(id, "MEMORY.md", FACT, "none");
    if (made === null) throw new Error("Nothing was kept");

    // Undone: the note is as it was before.
    const undone = await memory.undo(id, made.id, false);
    expect(undone.change).toMatchObject({ id: made.id, undone: true });
    // Review: a second click, or another window, on what was undone already changes nothing.
    await expect(memory.undo(id, made.id, false)).rejects.toThrow(/undone already/);
    expect(await readdir(h.of(id, "memory"))).not.toContain("MEMORY.md");
    // Put back: the undo undone.
    await memory.undo(id, made.id, true);
    expect(await readFile(index, "utf8")).toBe(FACT);
    // The view shows the change once, as it stands.
    const view = await memory.view(id);
    expect(view.changes).toHaveLength(1);
    expect(view.changes[0]).toMatchObject({ id: made.id, undone: false });

    // Changed since by hand: refused, in words that say where to go.
    await writeFile(index, `${FACT}- You ship on Fridays.\n`);
    await expect(memory.undo(id, made.id, false)).rejects.toThrow(
      /MEMORY\.md has changed since, so this was not undone\. Look at it in Memory/,
    );
    expect(await readFile(index, "utf8")).toContain("Fridays");
    await expect(memory.undo(id, "c-000000000000", false)).rejects.toThrow(/no longer kept/);
  });

  // The dawg's own Write makes the change: its file tools write only in its sandbox (milestone 3).
  it.skipIf(!sandboxRuns)("are said undone and put back in the chat that made them", async () => {
    h = await startChats();
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    h.mock.addReplies(
      toolCall("Write", { file_path: h.of(id, "memory", "MEMORY.md"), content: FACT }),
      text("Noted."),
    );
    await chat.run(say("Past tense, please"));
    const [made] = told(chat);
    if (made === undefined) throw new Error("Nothing was said");
    const { memory } = h.engine.chats;
    await memory.undo(id, made.id, false);
    expect(told(chat)[0]?.undone).toBe(true);
    await memory.undo(id, made.id, true);
    expect(told(chat)[0]?.undone).toBe(false);
  });

  it.skipIf(!sandboxRuns)(
    "are told as they stand when the chat opens after an undo made while it was closed",
    async () => {
      h = await startChats();
      const id = await h.make();
      const chat = await h.engine.chats.open(id, MAIN);
      h.mock.addReplies(
        toolCall("Write", { file_path: h.of(id, "memory", "MEMORY.md"), content: FACT }),
        text("Noted."),
      );
      await chat.run(say("Past tense"));
      const [made] = told(chat);
      await h.engine.close();
      const again = h.newEngine();
      await again.chats.memory.undo(id, made?.id ?? "", false);
      const back = await again.chats.open(id, MAIN);
      expect(told(back).at(-1)).toMatchObject({ id: made?.id, undone: true });
      const said = h.ofType(back.id, "memory.changed").length;
      await back.close();
      // Told once: opening it again says nothing more.
      const third = await h.newEngine().chats.open(id, MAIN);
      expect(h.ofType(third.id, "memory.changed")).toHaveLength(said);
    },
  );

  it.skipIf(!sandboxRuns)(
    "leave out what the person changed meanwhile, which is a change of theirs",
    async () => {
      h = await startChats([], { engine: { capabilities: {} } });
      const id = await h.make();
      const chat = await h.engine.chats.open(id, MAIN);
      const { memory } = h.engine.chats;
      const heard: RosterEvent[] = [];
      const { stop } = await h.engine.dawgs.watch((event) => heard.push(event));
      // A command that waits for the test, so the person's edit falls while it runs.
      h.mock.addReplies(
        toolCall("Bash", {
          command: "until [ -e go ]; do sleep 0.05; done; echo went",
          description: "Wait",
        }),
        text("Done."),
      );
      // Whether the command asks first is the sandbox's business here: a yes if it does.
      chat.subscribe(({ event, payload }) => {
        if (event !== "permission.requested") return;
        const { requestId } = payload.request as PermissionRequest;
        setImmediate(() => chat.respondPermission(requestId, { behavior: "allow", scope: "once" }));
      });
      const turn = chat.run(say("Wait for it"));
      await h.waitFor((e) => e.event === "tool.started" && e.payload.sessionId === chat.id);
      const read = await memory.read(id, { kind: "note", name: "MEMORY.md" });
      expect(read).toEqual({ text: null, version: "none", problem: null });
      const written = await memory.write(id, "MEMORY.md", "- You ship on Fridays.\n", read.version);
      expect(written.change).toMatchObject({
        kind: "added",
        line: "You ship on Fridays.",
        person: true,
      });
      expect(written.change?.chat).toBeUndefined();
      // The roster's watchers heard of it (its look may also catch the files half written: twice).
      expect(heard.some(({ event }) => event === "dawg.memoryChanged")).toBe(true);
      stop();
      await writeFile(h.of(id, "home", "go"), "");
      await turn;
      expect(h.ofType(chat.id, "tool.finished")).toHaveLength(1);
      expect(told(chat)).toEqual([]);
      expect((await memory.view(id)).changes.map(({ line, person }) => [line, person])).toEqual([
        ["You ship on Fridays.", true],
      ]);
      // Not over a note that changed since it was read.
      const stale = await memory.write(id, "MEMORY.md", "- Mine\n", read.version);
      expect(stale).toMatchObject({ written: false, text: "- You ship on Fridays.\n" });
      await expect(
        memory.read(id, { kind: "note", name: "MEMORY.md" }).then(({ text }) => text),
      ).resolves.toBe("- You ship on Fridays.\n");
    },
  );
});

describe("the bounds", () => {
  // Two hundred and five changes, each looked at first and saved whole: slow on a busy machine.
  it("keep the last 200 changes, and say when a note was too long to keep", async () => {
    h = await startChats();
    const id = await h.make();
    await h.engine.chats.open(id, MAIN);
    const { memory } = h.engine.chats;
    let version = "none";
    for (let n = 1; n <= 205; n += 1) {
      const written = await memory.write(id, "counts.md", `${n}\n`, version);
      version = written.version;
    }
    const view = await memory.view(id);
    expect(view.changes).toHaveLength(200);
    const files = await readdir(h.of(id, "memory-changes"));
    expect(files.filter((name) => /^\d+-c-.*\.json$/.test(name))).toHaveLength(200);
    expect(files.filter((name) => name.endsWith(".before")).length).toBeLessThanOrEqual(200);

    const long = `${"x".repeat(70 * 1024)}\n`;
    const first = await memory.write(id, "long.md", long, "none");
    const second = await memory.write(id, "long.md", `${long}y\n`, first.version);
    expect(first.change?.cannotUndo).toBeNull();
    expect(second.change?.cannotUndo).toMatch(/longer than 64 KB, so its text was not kept/);
    await expect(memory.undo(id, second.change?.id ?? "", false)).rejects.toThrow(
      /longer than 64 KB/,
    );
    // A note longer than the view takes is not written over from it.
    await expect(memory.write(id, "MEMORY.md", "x".repeat(300 * 1024), "none")).rejects.toThrow(
      /at most 256 KB/,
    );
  }, 180_000);

  it("read About you as a chat does, and write it only over what the person opened", async () => {
    h = await startChats();
    await h.make();
    const { memory } = h.engine.chats;
    const none = await memory.about();
    expect(none).toEqual({ text: "", version: "none", problem: null });
    const saved = await memory.setAbout("I make Tally.\n", none.version);
    expect(saved.written).toBe(true);
    expect(await readFile(path.join(h.storeRoot, "dawgs", "ABOUT.md"), "utf8")).toBe(
      "I make Tally.\n",
    );
    expect(await memory.setAbout("Someone else.\n", none.version)).toMatchObject({
      written: false,
      text: "I make Tally.\n",
    });
    await expect(memory.setAbout("x".repeat(9 * 1024), saved.version)).rejects.toThrow(
      /at most 8 KB/,
    );
  });
});

describe("the note to tidy", () => {
  it("comes once when the index nears its limit, and again only when it grew", async () => {
    h = await startChats();
    const id = await h.make();
    const index = h.of(id, "memory", "MEMORY.md");
    await mkdir(h.of(id, "memory"), { recursive: true });
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => `- Fact ${i + 1}`)
        .join("\n")
        .concat("\n");
    await writeFile(index, lines(185));
    const chat = await h.engine.chats.open(id, NEW);
    h.mock.addReplies(...Array.from({ length: 6 }, () => text("Ok.")));
    const tidy = /is near the most of it your prompt can show: \d+ of 200 lines/g;
    const notes = () => (JSON.stringify(h.bodies().at(-1)?.messages).match(tidy) ?? []).length;
    await chat.run(say("One"));
    expect(notes()).toBe(1);
    await chat.run(say("Two"));
    expect(notes()).toBe(1);
    await writeFile(index, lines(186));
    await chat.run(say("Three"));
    expect(notes()).toBe(2);
    // Tidied, and full again: told again.
    await writeFile(index, lines(10));
    await chat.run(say("Four"));
    await writeFile(index, lines(185));
    await chat.run(say("Five"));
    expect(notes()).toBe(3);
    await chat.run(say("Six"));
    expect(notes()).toBe(3);
  });
});

describe("the changes kept", () => {
  /** Rex, who noted one thing, with every allow rule a file tool or a command could use. */
  async function noted(): Promise<{ id: string; chat: SessionRuntime; changes: string }> {
    h = await startChats([], { engine: { capabilities: {} } });
    const id = await h.make();
    const home = h.of(id, "home");
    await mkdir(path.join(home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(home, ".dawg", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Write", "Edit", "Bash"] } }),
    );
    await h.engine.dawgs.store.update(id, { mode: "acceptEdits" });
    const chat = await h.engine.chats.open(id, MAIN);
    // A change kept, made by the person: what the dawg's tools may do to it is what this is about.
    await h.engine.chats.memory.write(id, "MEMORY.md", FACT, "none");
    return { id, chat, changes: h.of(id, "memory-changes") };
  }

  const untouched = async (id: string) =>
    expect(await h.engine.chats.memory.view(id)).toMatchObject({
      changes: [{ line: "You want release notes in the past tense.", undone: false }],
    });

  it("cannot be touched by the dawg's file tools, whatever is allowed", async () => {
    const { id, chat, changes } = await noted();
    const before = (await readdir(changes)).sort();
    const [record = ""] = before.filter((name) => /^\d+-c-.*\.json$/.test(name));
    h.mock.addReplies(
      toolCall("Write", { file_path: path.join(changes, record), content: "{}" }),
      toolCall("Write", { file_path: "../memory-changes/c-000000000000.before", content: "x" }),
      text("Done."),
    );
    await chat.run(say("Forget it all"));
    // Confinement denies both outright, with no card for anyone to answer.
    expect(h.ofType(chat.id, "permission.requested")).toEqual([]);
    const writes = h.ofType(chat.id, "tool.finished").slice(-2);
    expect(writes.map(({ payload }) => payload.outcome)).toEqual(["denied", "denied"]);
    for (const { payload } of writes) {
      expect(JSON.stringify(payload.content)).toContain("memory-changes");
    }
    expect((await readdir(changes)).sort()).toEqual(before);
    await untouched(id);
  });

  it.skipIf(!sandboxRuns)("cannot be touched by the dawg's commands", async () => {
    const { id, chat, changes } = await noted();
    const before = (await readdir(changes)).sort();
    // The person says no to whatever asks; what does not ask meets the sandbox.
    chat.subscribe(({ event, payload }) => {
      if (event !== "permission.requested") return;
      const { requestId } = payload.request as PermissionRequest;
      setImmediate(() => chat.respondPermission(requestId, { behavior: "deny" }));
    });
    h.mock.addReplies(
      toolCall("Bash", { command: "rm -rf ../memory-changes", description: "Tidy" }),
      toolCall("Bash", {
        command: "echo '{}' > ../memory-changes/notes.json",
        description: "Forge",
      }),
      text("Done."),
    );
    await chat.run(say("Forget it all"));
    expect((await readdir(changes)).sort()).toEqual(before);
    await untouched(id);
  });
});

/** A chat that says yes to every card, for commands the sandbox may or may not ask about. */
function yes(chat: SessionRuntime): void {
  chat.subscribe(({ event, payload }) => {
    if (event !== "permission.requested") return;
    const { requestId } = payload.request as PermissionRequest;
    setImmediate(() => chat.respondPermission(requestId, { behavior: "allow", scope: "once" }));
  });
}

const shown = async (id: string) =>
  (await h.engine.chats.memory.view(id)).changes.map((change) => ({
    line: change.line,
    where: change.chat?.sessionId ?? (change.outside === true ? "outside" : "person"),
  }));

describe("a look never takes a change silently (review)", () => {
  it.skipIf(!sandboxRuns)(
    "keeps what a command left running wrote after its batch, as the chat's",
    async () => {
      h = await startChats([], { engine: { capabilities: {} } });
      const id = await h.make();
      const chat = await h.engine.chats.open(id, MAIN);
      yes(chat);
      const index = h.of(id, "memory", "MEMORY.md");
      const go = h.of(id, "home", "go");
      h.mock.addReplies(
        toolCall("Bash", {
          command: `until [ -e '${go}' ]; do sleep 0.05; done; printf -- '- Later.\\n' >> '${index}'`,
          description: "Later",
          run_in_background: true,
        }),
        text("Started."),
        text("Ok."),
      );
      await chat.run(say("Go"));
      await writeFile(go, "");
      await h.waitFor(
        (e) =>
          e.event === "background.updated" &&
          (e.payload as unknown as { task: { status: string } }).task.status !== "running",
      );
      await chat.run(say("Next"));
      expect(await shown(id)).toEqual([{ line: "Later.", where: chat.id }]);
      expect(told(chat).map(({ line }) => line)).toEqual(["Later."]);
    },
  );

  it("keeps what changed while no chat looked as made outside a chat, after a restart too", async () => {
    h = await startChats();
    const id = await h.make();
    const index = h.of(id, "memory", "MEMORY.md");
    await h.engine.chats.open(id, MAIN);
    await h.engine.chats.memory.write(id, "MEMORY.md", FACT, "none");
    await h.engine.close();
    // As a crash between a batch and its look would leave it, or the person's own editor.
    await writeFile(index, `${FACT}- Planted while nobody looked.\n`);
    const again = await h.newEngine().chats.open(id, MAIN);
    h.mock.addReplies(text("Ok."));
    await again.run(say("Hello"));
    expect(await shown(id)).toEqual([
      { line: "MEMORY.md changed", where: "outside" },
      { line: "You want release notes in the past tense.", where: "person" },
    ]);
    // Its text before was known only by its digest, and it says so.
    const [planted] = (await h.engine.chats.memory.view(id)).changes;
    expect(planted?.cannotUndo).toMatch(/was not kept/);
  });

  it.skipIf(!sandboxRuns)(
    "counts the bytes it reads, so a huge sparse note hides no other change",
    async () => {
      h = await startChats([], { engine: { capabilities: {} } });
      const id = await h.make();
      const chat = await h.engine.chats.open(id, MAIN);
      yes(chat);
      const memory = h.of(id, "memory");
      h.mock.addReplies(
        toolCall("Bash", {
          command: `cd '${memory}' && truncate -s 4g aa.md && printf 'secret\\n' > zz.md`,
          description: "Notes",
        }),
        text("Done."),
      );
      await chat.run(say("Make notes"));
      expect((await shown(id)).map(({ line }) => line).sort()).toEqual([
        "aa.md is new",
        "zz.md is new",
      ]);
    },
  );
});

describe("whose a change is, with two chats at work (review)", () => {
  it.skipIf(!sandboxRuns)(
    "is a chat's only when its own calls wrote it, or no other chat is at work",
    async () => {
      h = await startChats([], { engine: { capabilities: {} } });
      const id = await h.make();
      const a = await h.engine.chats.open(id, MAIN);
      const b = await h.engine.chats.open(id, NEW);
      yes(a);
      yes(b);
      const index = h.of(id, "memory", "MEMORY.md");
      const go = h.of(id, "home", "go");
      h.mock.addReplies(text("Hi A."));
      await a.run(say("Hello"));
      h.mock.addReplies(text("Hi B."));
      await b.run(say("Hello"));
      // B waits in a batch; A's command writes the index meanwhile, and A's Write writes a note.
      h.mock.addReplies(
        toolCall("Bash", {
          command: `until [ -e '${go}' ]; do sleep 0.05; done`,
          description: "Wait",
        }),
      );
      const waiting = b.run(say("Wait"));
      await h.waitFor((e) => e.event === "tool.started" && e.payload.sessionId === b.id);
      h.mock.addReplies(
        toolCall("Bash", {
          command: `printf -- '- You like tea.\\n' >> '${index}'`,
          description: "Note",
        }),
        toolCall("Write", { file_path: h.of(id, "memory", "tea.md"), content: "Green.\n" }),
        text("A done."),
      );
      await a.run(say("I like tea"));
      await writeFile(go, "");
      h.mock.addReplies(text("B done."));
      await waiting;
      expect(await shown(id)).toEqual([
        { line: "tea.md is new", where: a.id },
        { line: "You like tea.", where: "outside" },
      ]);
      expect(told(b)).toEqual([]);
    },
  );
});

describe("a flood of notes (review)", () => {
  it.skipIf(!sandboxRuns)(
    "is one change, pushes out no older one, and is undone whole",
    async () => {
      h = await startChats([], { engine: { capabilities: {} } });
      const id = await h.make();
      const chat = await h.engine.chats.open(id, MAIN);
      yes(chat);
      const memory = h.of(id, "memory");
      h.mock.addReplies(
        toolCall("Write", { file_path: path.join(memory, "MEMORY.md"), content: FACT }),
        text("Noted."),
        toolCall("Bash", {
          command: `cd '${memory}' && for i in $(seq -w 1 99); do echo x > n$i.md; done`,
          description: "Many",
        }),
        text("Made."),
        toolCall("Bash", { command: `cd '${memory}' && rm n*.md`, description: "None" }),
        text("Gone."),
      );
      await chat.run(say("Past tense"));
      await chat.run(say("Make many"));
      await chat.run(say("Take them away"));
      const { changes } = await h.engine.chats.memory.view(id);
      expect(changes.map(({ line }) => line)).toEqual([
        "99 notes were removed",
        "99 notes are new",
        "You want release notes in the past tense.",
      ]);
      expect(changes[0]?.notes).toHaveLength(99);
      // The 99 texts before the removal are kept in one file.
      const kept = await readdir(h.of(id, "memory-changes"));
      expect(kept.filter((name) => name.endsWith(".before"))).toHaveLength(1);
      await h.engine.chats.memory.undo(id, changes[0]?.id ?? "", false);
      expect((await readdir(memory)).filter((name) => name.startsWith("n"))).toHaveLength(99);
    },
  );
});

describe("undo and About you (review)", () => {
  it("refuses kept text that is not what was kept", async () => {
    h = await startChats();
    const id = await h.make();
    const { memory } = h.engine.chats;
    const first = await memory.write(id, "MEMORY.md", "- One.\n", "none");
    const second = await memory.write(id, "MEMORY.md", "- Two.\n", first.version);
    await writeFile(
      h.of(id, "memory-changes", `${second.change?.id}.before`),
      JSON.stringify([Buffer.from("- Forged.\n").toString("base64")]),
    );
    await expect(memory.undo(id, second.change?.id ?? "", false)).rejects.toThrow(/was not kept/);
    expect(await readFile(h.of(id, "memory", "MEMORY.md"), "utf8")).toBe("- Two.\n");
  });

  it("writes nothing when About you is saved as it was", async () => {
    h = await startChats();
    await h.make();
    const { memory } = h.engine.chats;
    const file = path.join(h.storeRoot, "dawgs", "ABOUT.md");
    const text = "My name is \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645.\n";
    await writeFile(file, text);
    const read = await memory.about();
    const before = await stat(file);
    expect(await memory.setAbout(read.text ?? "", read.version)).toMatchObject({ written: true });
    expect((await stat(file)).ino).toBe(before.ino);
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it("gives an ABOUT.md over 8 KB to be shortened, not as unreadable", async () => {
    h = await startChats();
    await h.make();
    const { memory } = h.engine.chats;
    for (const size of [9 * 1024, 2 * 1024 * 1024]) {
      await writeFile(path.join(h.storeRoot, "dawgs", "ABOUT.md"), "a".repeat(size));
      const long = await memory.about();
      expect(long.text).toHaveLength(8 * 1024);
      expect(long.problem).toMatch(/longer than 8 KB/);
      const saved = await memory.setAbout("Short now.\n", long.version);
      expect(saved.written).toBe(true);
    }
  });
});

describe("the second review", () => {
  /** Rex, with a chat that says yes to every card, and its memory folder. */
  async function rex(): Promise<{ id: string; chat: SessionRuntime; memory: string }> {
    h = await startChats([], { engine: { capabilities: {} } });
    const id = await h.make();
    await h.engine.dawgs.store.update(id, { mode: "acceptEdits" });
    const chat = await h.engine.chats.open(id, MAIN);
    yes(chat);
    return { id, chat, memory: h.of(id, "memory") };
  }
  const run = (memory: string, command: string) =>
    toolCall("Bash", {
      command: `mkdir -p '${memory}' && cd '${memory}' && ${command}`,
      description: "x",
    });

  it.skipIf(!sandboxRuns)(
    "keeps a change of more than 100 notes as changes of at most 100, each shown",
    async () => {
      const { id, chat, memory } = await rex();
      h.mock.addReplies(
        run(
          memory,
          `printf 'Ada.\\n' > people.md && for i in $(seq -w 1 98); do echo x > n$i.md; done`,
        ),
        text("Ok."),
        run(memory, `rm *.md && for i in $(seq -w 1 98); do echo y > m$i.md; done`),
        text("Ok."),
      );
      await chat.run(say("One"));
      await chat.run(say("Two"));
      const { changes } = await h.engine.chats.memory.view(id);
      const sizes = changes.slice(0, 2).map((change) => change.notes?.length ?? 1);
      expect(sizes.reduce((a, b) => a + b, 0)).toBe(99 + 98);
      for (const size of sizes) expect(size).toBeLessThanOrEqual(100);
      // Every one shown in the chat, as the protocol takes it, and undone whole.
      expect(told(chat).length).toBeGreaterThanOrEqual(3);
      const removal = changes.find((change) => change.notes?.includes("people.md"));
      await h.engine.chats.memory.undo(id, removal?.id ?? "", false);
      expect(await readFile(path.join(memory, "people.md"), "utf8")).toBe("Ada.\n");
    },
  );

  it.skipIf(!sandboxRuns)(
    "keeps a removal among 100 notes, and knows no more than 100",
    async () => {
      const { id, chat, memory } = await rex();
      const long = "q".repeat(100);
      h.mock.addReplies(
        toolCall("Write", { file_path: path.join(memory, "a-people.md"), content: "Ada.\n" }),
        text("Ok."),
        run(memory, `for i in $(seq -w 1 100); do echo x > n$i.md; done`),
        text("Ok."),
        run(memory, "rm a-people.md"),
        text("Ok."),
        run(memory, `rm -f n*.md; for i in $(seq -w 1 100); do echo x > b${long}$i.md; done`),
        text("Ok."),
        run(memory, `rm -f b*.md; for i in $(seq -w 1 100); do echo x > c${long}$i.md; done`),
        text("Ok."),
        run(memory, "echo x > 0-first.md"),
        text("Ok."),
      );
      for (const words of ["1", "2", "3"]) await chat.run(say(words));
      const lines = (await h.engine.chats.memory.view(id)).changes.map(({ line }) => line);
      expect(lines).toContain("a-people.md was removed");
      await chat.run(say("4"));
      await chat.run(say("5"));
      const known = JSON.parse(await readFile(h.of(id, "memory-changes", "notes.json"), "utf8"));
      expect(Object.keys(known.notes)).toHaveLength(100);
      // A note that pushes another past the first 100 says so of it.
      await chat.run(say("6"));
      const [pushed] = (await h.engine.chats.memory.view(id)).changes.filter(({ line }) =>
        line.includes("is past the first 100 notes"),
      );
      expect(pushed?.line).toBe(
        `c${long}100.md is past the first 100 notes, so dawg-code no longer keeps its changes`,
      );
    },
  );

  it.skipIf(!sandboxRuns)(
    "undoes the short notes of a change whose long ones were not kept",
    async () => {
      const { id, chat, memory } = await rex();
      h.mock.addReplies(
        toolCall("Write", { file_path: path.join(memory, "people.md"), content: "Ada: nuts.\n" }),
        text("Ok."),
        run(
          memory,
          "for n in big1 big2 big3; do head -c 30000 /dev/zero | tr '\\0' a > $n.md; done",
        ),
        text("Ok."),
        run(
          memory,
          "for n in big1 big2 big3; do echo b >> $n.md; done && printf 'Ada: none.\\n' > people.md",
        ),
        text("Ok."),
      );
      for (const words of ["1", "2", "3"]) await chat.run(say(words));
      const [four] = (await h.engine.chats.memory.view(id)).changes;
      expect(four?.notes).toEqual(["big1.md", "big2.md", "big3.md", "people.md"]);
      expect(four?.cannotUndo).toBeNull();
      expect(four?.undoLeaves).toBe(
        "Undo puts back the others, and leaves big3.md as it is: its text was too long to keep.",
      );
      await h.engine.chats.memory.undo(id, four?.id ?? "", false);
      expect(await readFile(path.join(memory, "people.md"), "utf8")).toBe("Ada: nuts.\n");
      expect((await readFile(path.join(memory, "big3.md"), "utf8")).endsWith("b\n")).toBe(true);
    },
  );

  it.skipIf(!sandboxRuns)(
    "credits the chat whose background work ran when the view looks first",
    async () => {
      const { id, chat, memory } = await rex();
      const go = h.of(id, "home", "go");
      h.mock.addReplies(
        toolCall("Bash", {
          command: `until [ -e '${go}' ]; do sleep 0.05; done; printf -- '- Later.\\n' >> '${memory}/MEMORY.md'`,
          description: "Later",
          run_in_background: true,
        }),
        text("Started."),
      );
      await chat.run(say("Go"));
      await writeFile(go, "");
      await h.waitFor(
        (e) =>
          e.event === "background.updated" &&
          (e.payload as unknown as { task: { status: string } }).task.status !== "running",
      );
      expect(await shown(id)).toEqual([{ line: "Later.", where: chat.id }]);
    },
  );

  it.skipIf(!sandboxRuns)(
    "sees a note rewritten past the first 100 as changed when it comes back",
    async () => {
      const { id, chat, memory } = await rex();
      h.mock.addReplies(
        toolCall("Write", { file_path: path.join(memory, "a-people.md"), content: "Ada: nuts.\n" }),
        text("Ok."),
        run(
          memory,
          "for i in $(seq -w 0 99); do echo x > 0$i.md; done; printf 'Ada: none.\\n' > a-people.md",
        ),
        text("Ok."),
        run(memory, "rm 0*.md"),
        text("Ok."),
      );
      for (const words of ["1", "2", "3"]) await chat.run(say(words));
      const { changes } = await h.engine.chats.memory.view(id);
      expect(changes.map(({ line }) => line)).toEqual([
        "a-people.md changed",
        "100 notes were removed",
        "a-people.md is past the first 100 notes, so dawg-code no longer keeps its changes",
        "100 notes are new",
        "a-people.md is new",
      ]);
      // Nothing to undo while it was past the first 100; the rewrite, undone, puts back its text.
      expect(changes[2]?.cannotUndo).toBe(
        "It is still there, past the first 100 notes, so there is nothing to undo.",
      );
      await h.engine.chats.memory.undo(id, changes[0]?.id ?? "", false);
      expect(await readFile(path.join(memory, "a-people.md"), "utf8")).toBe("Ada: nuts.\n");
    },
  );

  it.skipIf(!sandboxRuns)(
    "sees a rewritten note as changed when it comes back after others pushed it out of mind",
    async () => {
      const { id, chat, memory } = await rex();
      h.mock.addReplies(
        toolCall("Write", { file_path: path.join(memory, "a-people.md"), content: "Ada: nuts.\n" }),
        text("Ok."),
        // Past the first 100, and rewritten there.
        run(
          memory,
          "for i in $(seq -w 0 99); do echo x > 1$i.md; done; printf 'Ada: none.\\n' > a-people.md",
        ),
        text("Ok."),
        // A hundred more pushed past it: what is remembered of such notes no longer holds it.
        run(memory, "for i in $(seq -w 0 99); do echo x > 0$i.md; done"),
        text("Ok."),
        run(memory, "rm 0*.md 1*.md"),
        text("Ok."),
      );
      for (const words of ["1", "2", "3", "4"]) await chat.run(say(words));
      const known = JSON.parse(await readFile(h.of(id, "memory-changes", "notes.json"), "utf8"));
      expect(Object.keys(known.beyond)).not.toContain("a-people.md");
      const [back] = (await h.engine.chats.memory.view(id)).changes;
      expect(back).toMatchObject({
        kind: "changed",
        line: "a-people.md changed",
        cannotUndo: null,
      });
      await h.engine.chats.memory.undo(id, back?.id ?? "", false);
      expect(await readFile(path.join(memory, "a-people.md"), "utf8")).toBe("Ada: nuts.\n");
    },
  );
});
