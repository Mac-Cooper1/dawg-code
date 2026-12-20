/**
 * Phase 6, milestone 19: the mode a program gives a dawg's chat. It is that session's alone, it is
 * never looser than the dawg's own, and nothing of it reaches the dawg's record or its other chats;
 * nor does a program's yes to a plan, or the person's plain yes to one the chat made by itself.
 *
 * What a mode comes to is told by a file written in a folder the dawg was given: in its own home it
 * writes without asking in every mode, which would tell nothing.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { PermissionMode, PlanResponse } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionRuntime } from "../runtime/session.ts";
import { type ChatHarness, MAIN, NEW, say, startChats } from "./__fixtures__/chats.ts";
import { giveGrant } from "./grants.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const answering = { engine: { capabilities: {} } };
const recordMode = async (id: string) => (await h.engine.dawgs.store.get(id)).record.mode;
const PLAN = toolCall("ExitPlanMode", { plan: "1. Look." });

/** Answers the next plan of a chat with a program's yes. */
async function yesOnce(chat: SessionRuntime, after = 0): Promise<void> {
  const { payload } = await h.waitFor(
    (e) => e.event === "plan.proposed" && e.payload.sessionId === chat.id && e.payload.seq > after,
  );
  chat.respondPlan(String(payload.requestId), { decision: "approve", once: true });
}

/**
 * What becomes of a write in the folder the dawg was given, by the mode it is made in. One let
 * through is not looked at further: where the sandbox cannot run, it then fails.
 */
const WRITES: Partial<Record<PermissionMode, "asked" | "refused" | "let through">> = {
  default: "asked",
  dontAsk: "refused",
  acceptEdits: "let through",
};

/** A dawg in `mode`, with a folder of the person's it may write in, and `script` to answer it. */
async function withFolder(mode: PermissionMode, script: (folder: string) => ScriptReply[]) {
  h = await startChats([], answering);
  const id = await h.make();
  const { store } = h.engine.dawgs;
  await store.update(id, { mode: mode as "default" });
  const folder = path.join(h.root, "given");
  await mkdir(folder);
  const places = { dataRoot: h.storeRoot, homeDir: h.home };
  await giveGrant(store, id, { kind: "folder", path: folder, write: true }, places);
  h.mock.addReplies(...script(folder));
  return id;
}

const writeIn = (folder: string) =>
  toolCall("Write", { file_path: path.join(folder, "note.txt"), content: "x" });

/** Says no to whatever the chat asks, and tells what became of its write in the folder. */
function watchWrite(chat: SessionRuntime): () => string {
  let asked = false;
  chat.subscribe((e) => {
    if (e.event !== "permission.requested") return;
    asked = true;
    const { requestId } = e.payload.request as { requestId: string };
    chat.respondPermission(requestId, { behavior: "deny" });
  });
  return () => {
    const last = h.ofType(chat.id, "tool.finished").at(-1)?.payload;
    expect(last?.toolName).toBe("Write");
    return last?.outcome !== "denied" ? "let through" : asked ? "asked" : "refused";
  };
}

/** The person changes the dawg's mode: in this process, or in another. */
async function setDawg(id: string, mode: PermissionMode, here: boolean): Promise<void> {
  const { store } = (here ? h.engine : h.newEngine()).dawgs;
  await store.update(id, { mode: mode as "default" });
  if (here) h.engine.chats.modeChanged(id, mode as "default");
}

it.each(Object.entries(WRITES) as [PermissionMode, string][])(
  "a write in a folder given to a dawg in %s is %s",
  async (mode, outcome) => {
    const id = await withFolder(mode, (folder) => [writeIn(folder), text("Done.")]);
    const chat = await h.engine.chats.open(id, MAIN);
    const wrote = watchWrite(chat);
    await chat.run(say("Write it"));
    expect([chat.mode, wrote()]).toEqual([mode, outcome]);
  },
);

describe("a program's mode in a dawg's chat", () => {
  it.each<{ dawg: PermissionMode; asked: PermissionMode; has: PermissionMode }>([
    { dawg: "default", asked: "acceptEdits", has: "default" },
    { dawg: "default", asked: "auto", has: "default" },
    { dawg: "default", asked: "bypassPermissions", has: "default" },
    { dawg: "default", asked: "dontAsk", has: "dontAsk" },
    { dawg: "default", asked: "plan", has: "plan" },
    { dawg: "dontAsk", asked: "default", has: "dontAsk" },
    { dawg: "plan", asked: "acceptEdits", has: "plan" },
    { dawg: "acceptEdits", asked: "default", has: "default" },
    { dawg: "acceptEdits", asked: "acceptEdits", has: "acceptEdits" },
    // Neither is stricter than the other, so neither holds.
    { dawg: "acceptEdits", asked: "auto", has: "default" },
  ])("asked for $asked where the dawg has $dawg, it has $has", async ({ dawg, asked, has }) => {
    h = await startChats([], answering);
    const id = await h.make();
    await h.engine.dawgs.store.update(id, { mode: dawg as "default" });
    const one = await h.engine.chats.open(id, NEW);
    const two = await h.engine.chats.open(id, NEW);
    expect(one.takeOwnMode(asked)).toBe(has);
    expect([one.mode, two.mode, await recordMode(id)]).toEqual([has, dawg, dawg]);
  });

  it("stays within the dawg's when the person changes it, and goes with the session", async () => {
    h = await startChats([text("Yes."), text("Yes.")], answering);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    const other = await h.engine.chats.open(id, NEW);
    chat.takeOwnMode("default");
    // Loosened by the person: the program asked for no more than default.
    await h.engine.setMode(other, "acceptEdits");
    expect([chat.mode, other.mode]).toEqual(["default", "acceptEdits"]);
    // Tightened by the person: it holds here too, at once or (elsewhere) at the next turn.
    await h.engine.setMode(other, "dontAsk");
    expect(chat.mode).toBe("dontAsk");
    await h.newEngine().dawgs.store.update(id, { mode: "plan" });
    await chat.run(say("And now?"));
    expect(chat.mode).toBe("plan");
    // /clear goes on under it; the chat opened again later has the dawg's.
    await h.engine.setMode(other, "acceptEdits");
    const role = chat.dawg;
    if (role === null) throw new Error("no dawg");
    const next = await h.engine.chats.clear(chat, role);
    expect(next.mode).toBe("default");
    await next.close();
    expect((await h.engine.resumeSession(next.id)).mode).toBe("acceptEdits");
    expect(await recordMode(id)).toBe("acceptEdits");
  });

  it("a plan it asked for ends with its yes, and leaves the mode it had before", async () => {
    h = await startChats([PLAN, text("Planned."), text("More.")], answering);
    const id = await h.make();
    await h.engine.dawgs.store.update(id, { mode: "acceptEdits" });
    const chat = await h.engine.chats.open(id, MAIN);
    chat.takeOwnMode("dontAsk");
    expect(chat.takeOwnMode("plan")).toBe("plan");
    const turn = chat.run(say("Plan it"));
    await yesOnce(chat);
    await turn;
    expect([chat.mode, await recordMode(id)]).toEqual(["dontAsk", "acceptEdits"]);
    await chat.run(say("Go on"));
    expect(chat.mode).toBe("dontAsk");
  });

  it.each<{ before: PermissionMode; now: PermissionMode; goesOn: PermissionMode; here: boolean }>(
    [true, false].flatMap((here) => [
      { before: "acceptEdits", now: "acceptEdits", goesOn: "acceptEdits", here },
      { before: "acceptEdits", now: "auto", goesOn: "default", here },
      { before: "acceptEdits", now: "default", goesOn: "default", here },
      { before: "acceptEdits", now: "dontAsk", goesOn: "dontAsk", here },
      { before: "acceptEdits", now: "plan", goesOn: "default", here },
      { before: "auto", now: "acceptEdits", goesOn: "default", here },
      // As the chat opened: default where auto mode cannot run.
      { before: "auto", now: "auto", goesOn: "auto", here },
      { before: "auto", now: "default", goesOn: "default", here },
      { before: "auto", now: "dontAsk", goesOn: "dontAsk", here },
      { before: "auto", now: "plan", goesOn: "default", here },
      { before: "default", now: "acceptEdits", goesOn: "default", here },
      { before: "default", now: "dontAsk", goesOn: "dontAsk", here },
    ]),
  )(
    "goes on after a yes within the dawg as it is now ($now; changed here: $here), not as it was ($before)",
    async ({ before, now, goesOn, here }) => {
      const id = await withFolder(before, (folder) => [PLAN, writeIn(folder), text("Planned.")]);
      const chat = await h.engine.chats.open(id, MAIN);
      const opened = chat.mode;
      const wrote = watchWrite(chat);
      expect(chat.takeOwnMode("plan")).toBe("plan");
      const turn = chat.run(say("Plan it"));
      await h.waitFor((e) => e.event === "plan.proposed" && e.payload.sessionId === chat.id);
      await setDawg(id, now, here);
      await yesOnce(chat);
      await turn;
      const expected = goesOn === "auto" ? opened : goesOn;
      expect([chat.mode, await recordMode(id)]).toEqual([expected, now]);
      // In auto mode it is the check's to say.
      if (expected !== "auto") expect(wrote()).toBe(WRITES[expected]);
    },
  );

  it("a yes to a plan of the dawg's own plan mode holds for that turn alone", async () => {
    h = await startChats([PLAN, text("Planned."), PLAN, text("Again.")], answering);
    const id = await h.make();
    await h.engine.dawgs.store.update(id, { mode: "plan" });
    const chat = await h.engine.chats.open(id, MAIN);
    const other = await h.engine.chats.open(id, NEW);
    const turn = chat.run(say("Plan it"));
    await yesOnce(chat);
    await turn;
    // The plan is carried out in this turn; the record and the dawg's other chats hear nothing.
    expect([chat.mode, other.mode, await recordMode(id)]).toEqual(["default", "plan", "plan"]);
    const seq = h.ofType(chat.id, "plan.proposed").at(-1)?.payload.seq ?? 0;
    const again = chat.run(say("Now something else"));
    await h.waitFor(
      (e) => e.event === "plan.proposed" && e.payload.sessionId === chat.id && e.payload.seq > seq,
    );
    // The next turn began in the dawg's own mode.
    expect(chat.mode).toBe("plan");
    await yesOnce(chat, seq);
    await again;
    expect(await recordMode(id)).toBe("plan");
  });
});

describe("the person's yes to a plan a chat made by itself", () => {
  interface Case {
    /** The dawg's mode while the plan waits, and the mode the yes names. */
    now: PermissionMode;
    named?: PermissionMode;
    goesOn: PermissionMode;
    /** The dawg's mode afterwards. */
    record: PermissionMode;
    here: boolean;
  }
  const cases: Case[] = [true, false].flatMap((here) => [
    { now: "acceptEdits", goesOn: "acceptEdits", record: "acceptEdits", here },
    { now: "default", goesOn: "default", record: "default", here },
    { now: "dontAsk", goesOn: "dontAsk", record: "dontAsk", here },
    // The plan mode the person gave the dawg meanwhile is not what the yes is about.
    { now: "plan", goesOn: "default", record: "plan", here },
    // A mode it cannot have chooses nothing: neither for this chat nor for the dawg.
    { now: "default", named: "bypassPermissions", goesOn: "default", record: "default", here },
    { now: "dontAsk", named: "bypassPermissions", goesOn: "dontAsk", record: "dontAsk", here },
    { now: "plan", named: "bypassPermissions", goesOn: "default", record: "plan", here },
    { now: "default", named: "plan", goesOn: "default", record: "default", here },
    // One it can have is the person's choice, for the dawg.
    { now: "dontAsk", named: "acceptEdits", goesOn: "acceptEdits", record: "acceptEdits", here },
    { now: "plan", named: "acceptEdits", goesOn: "acceptEdits", record: "acceptEdits", here },
  ]);

  it.each(cases)(
    "naming $named, with the dawg in $now by then (changed here: $here): goes on in $goesOn, the dawg in $record",
    async ({ now, named, goesOn, record, here }) => {
      const id = await withFolder("acceptEdits", (folder) => [
        toolCall("EnterPlanMode", {}),
        PLAN,
        writeIn(folder),
        text("Done."),
        text("More."),
      ]);
      const chat = await h.engine.chats.open(id, MAIN);
      const other = await h.engine.chats.open(id, NEW);
      const wrote = watchWrite(chat);
      const turn = chat.run(say("Think first"));
      const { payload } = await h.waitFor(
        (e) => e.event === "plan.proposed" && e.payload.sessionId === chat.id,
      );
      await setDawg(id, now, here);
      const yes: PlanResponse = { decision: "approve", ...(named && { mode: named }) };
      chat.respondPlan(String(payload.requestId), yes);
      await turn;
      expect([chat.mode, await recordMode(id), wrote()]).toEqual([goesOn, record, WRITES[goesOn]]);
      // From the next turn on, this chat and the dawg's others are in the dawg's mode again.
      await chat.run(say("Go on"));
      expect(chat.mode).toBe(record);
      if (here) expect(other.mode).toBe(record);
    },
  );
});
