/**
 * Phase 6, milestone 19: the mode a program gives a dawg's chat. It is that session's alone, it is
 * never looser than the dawg's own, and nothing of it reaches the dawg's record or its other chats;
 * nor does a program's yes to a plan.
 */
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionMode } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionRuntime } from "../runtime/session.ts";
import { type ChatHarness, MAIN, NEW, say, startChats } from "./__fixtures__/chats.ts";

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
      h = await startChats([PLAN, text("Planned."), text("More.")], answering);
      const id = await h.make();
      const { store } = h.engine.dawgs;
      await store.update(id, { mode: before as "default" });
      const chat = await h.engine.chats.open(id, MAIN);
      const opened = chat.mode;
      expect(chat.takeOwnMode("plan")).toBe("plan");
      const turn = chat.run(say("Plan it"));
      await h.waitFor((e) => e.event === "plan.proposed" && e.payload.sessionId === chat.id);
      // The person changes the dawg while the plan waits: in this process, or in another.
      await (here ? store : h.newEngine().dawgs.store).update(id, { mode: now as "default" });
      if (here) h.engine.chats.modeChanged(id, now as "default");
      await yesOnce(chat);
      await turn;
      const expected = goesOn === "auto" ? opened : goesOn;
      expect([chat.mode, await recordMode(id)]).toEqual([expected, now]);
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
