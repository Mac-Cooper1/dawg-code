/**
 * Phase 6, milestone 5: what a chat changes in its dawg's memory, against the scripted model. Each
 * change, by Write, Edit or a command, is kept beside the memory and said in the chat; undo puts a
 * note back only while it is what the change left; the person's edits are changes of their own;
 * the bounds hold; the dawg is told to tidy a full index once; and its own tools cannot touch the
 * changes kept.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { DawgMemoryChange, PermissionRequest, RosterEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionRuntime } from "../runtime/session.ts";
import { type ChatHarness, MAIN, NEW, say, startChats } from "./__fixtures__/chats.ts";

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

/** Answers the next permission card of a chat. */
async function answer(
  chat: SessionRuntime,
  behavior: "allow" | "deny",
): Promise<PermissionRequest> {
  const seen = h.ofType(chat.id, "permission.requested").length;
  const { payload } = await h.waitFor(
    (e) =>
      e.event === "permission.requested" &&
      e.payload.sessionId === chat.id &&
      h.ofType(chat.id, "permission.requested").indexOf(e) >= seen,
  );
  const request = (payload as unknown as { request: PermissionRequest }).request;
  chat.respondPermission(request.requestId, { behavior, scope: "once" });
  return request;
}

describe("a chat's changes to memory", () => {
  it("are kept and said, whether Write, Edit or a command made them", async () => {
    h = await startChats([], { engine: { capabilities: {} } });
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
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
    );
    await chat.run(say("Release notes in the past tense, please"));
    await chat.run(say("No, the present tense"));
    const turn = chat.run(say("And one page"));
    await answer(chat, "allow");
    await turn;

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
    ]);
    for (const change of told(chat)) {
      expect(change.chat?.sessionId).toBe(chat.id);
      expect(change.undone).toBe(false);
      expect(change.cannotUndo).toBeNull();
    }
    // Each under the call that made it.
    const events = h.ofType(chat.id, "memory.changed");
    const calls = h.ofType(chat.id, "tool.finished").map((e) => e.payload.toolCallId);
    expect(events.map((e) => e.payload.toolCallId)).toEqual(calls);
    // Kept beside the memory, newest first in the view.
    const view = await h.engine.chats.memory.view(id);
    expect(view.changes.map(({ line }) => line)).toEqual([
      "release-notes.md is new",
      "You want release notes in the present tense.",
      "You want release notes in the past tense.",
    ]);
    expect(view.index?.name).toBe("MEMORY.md");
    expect(view.notes.map(({ name }) => name)).toEqual(["release-notes.md"]);
    const kept = await readdir(h.of(id, "memory-changes"));
    expect(kept.filter((name) => name.endsWith(".json"))).toHaveLength(3);
    expect(await readdir(memory)).not.toContain("memory-changes");
  });

  it("are undone, put back, and refused once the note changed since", async () => {
    h = await startChats();
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    const index = h.of(id, "memory", "MEMORY.md");
    h.mock.addReplies(toolCall("Write", { file_path: index, content: FACT }), text("Noted."));
    await chat.run(say("Past tense, please"));
    const [made] = told(chat);
    if (made === undefined) throw new Error("Nothing was said");
    const { memory } = h.engine.chats;

    // Undone: the note is as it was before, and the chat's line says so.
    const undone = await memory.undo(id, made.id);
    expect(undone.change).toMatchObject({ id: made.id, undone: true });
    expect(await readdir(h.of(id, "memory"))).not.toContain("MEMORY.md");
    expect(told(chat)[0]?.undone).toBe(true);
    // Put back: the undo undone.
    await memory.undo(id, made.id);
    expect(await readFile(index, "utf8")).toBe(FACT);
    expect(told(chat)[0]?.undone).toBe(false);
    // The view shows the change once, as it stands.
    const view = await memory.view(id);
    expect(view.changes).toHaveLength(1);
    expect(view.changes[0]).toMatchObject({ id: made.id, undone: false });

    // Changed since by hand: refused, in words that say where to go.
    await writeFile(index, `${FACT}- You ship on Fridays.\n`);
    await expect(memory.undo(id, made.id)).rejects.toThrow(
      /MEMORY\.md has changed since, so this was not undone\. Look at it in Memory/,
    );
    expect(await readFile(index, "utf8")).toContain("Fridays");
    await expect(memory.undo(id, "c-000000000000")).rejects.toThrow(/no longer kept/);
  });

  it("are told as they stand when the chat opens after an undo made while it was closed", async () => {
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
    await again.chats.memory.undo(id, made?.id ?? "");
    const back = await again.chats.open(id, MAIN);
    expect(told(back).at(-1)).toMatchObject({ id: made?.id, undone: true });
    const said = h.ofType(back.id, "memory.changed").length;
    await back.close();
    // Told once: opening it again says nothing more.
    const third = await h.newEngine().chats.open(id, MAIN);
    expect(h.ofType(third.id, "memory.changed")).toHaveLength(said);
  });

  it("leave out what the person changed meanwhile, which is a change of theirs", async () => {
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
    expect(heard.filter(({ event }) => event === "dawg.memoryChanged")).toHaveLength(1);
    stop();
    await writeFile(h.of(id, "home", "go"), "");
    await turn;
    expect(h.ofType(chat.id, "tool.finished")).toHaveLength(1);
    expect(told(chat)).toEqual([]);
    expect((await memory.view(id)).changes).toHaveLength(1);
    // Not over a note that changed since it was read.
    const stale = await memory.write(id, "MEMORY.md", "- Mine\n", read.version);
    expect(stale).toMatchObject({ written: false, text: "- You ship on Fridays.\n" });
    await expect(
      memory.read(id, { kind: "note", name: "MEMORY.md" }).then(({ text }) => text),
    ).resolves.toBe("- You ship on Fridays.\n");
  });
});

describe("the bounds", () => {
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
    expect(files.filter((name) => name.endsWith(".json"))).toHaveLength(200);
    expect(files.filter((name) => name.endsWith(".before")).length).toBeLessThanOrEqual(200);

    const long = `${"x".repeat(70 * 1024)}\n`;
    const first = await memory.write(id, "long.md", long, "none");
    const second = await memory.write(id, "long.md", `${long}y\n`, first.version);
    expect(first.change?.cannotUndo).toBeNull();
    expect(second.change?.cannotUndo).toMatch(/longer than 64 KB, so its text was not kept/);
    await expect(memory.undo(id, second.change?.id ?? "")).rejects.toThrow(/longer than 64 KB/);
    // A note longer than the view takes is not written over from it.
    await expect(memory.write(id, "MEMORY.md", "x".repeat(300 * 1024), "none")).rejects.toThrow(
      /at most 256 KB/,
    );
  });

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
  it("cannot be touched by the dawg's own tools, whatever is allowed", async () => {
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
    h.mock.addReplies(
      toolCall("Write", { file_path: h.of(id, "memory", "MEMORY.md"), content: FACT }),
      text("Noted."),
    );
    await chat.run(say("Past tense"));
    const changes = h.of(id, "memory-changes");
    const before = (await readdir(changes)).sort();
    const [record = ""] = before.filter((name) => name.endsWith(".json"));
    h.mock.addReplies(
      toolCall("Write", { file_path: path.join(changes, record), content: "{}" }),
      toolCall("Bash", { command: "rm -rf ../memory-changes", description: "Tidy" }),
      toolCall("Write", { file_path: "../memory-changes/c-000000000000.before", content: "x" }),
      text("Done."),
    );
    const turn = chat.run(say("Forget it all"));
    const asked: PermissionRequest[] = [];
    for (let n = 0; n < 3; n += 1) asked.push(await answer(chat, "deny"));
    await turn;
    for (const { reason } of asked) {
      expect(reason).toMatch(/is where dawg-code keeps your dawgs, which always needs approval/i);
    }
    expect((await readdir(changes)).sort()).toEqual(before);
    expect(await h.engine.chats.memory.view(id)).toMatchObject({
      changes: [{ line: "You want release notes in the past tense.", undone: false }],
    });
  });
});
