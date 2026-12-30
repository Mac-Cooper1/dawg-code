/**
 * What a chat keeps beside its transcript (`chat.json`, ./chat-state.ts) reaches the disk in the
 * order it was kept, and all of it before the chat is closed. A chat that goes into plan mode by
 * itself does not wait for that write: on a disk that was slow to take it, closing dawg-code just
 * then lost the plan mode, and the chat opened again in its dawg's mode with its plan still waiting.
 *
 * The disk is made slow here: a write of the state that says the chat plans by itself is held for
 * as long as a test asks, and every other write goes straight through.
 */
import { readFile } from "node:fs/promises";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChatHarness, MAIN, say, startChats } from "./__fixtures__/chats.ts";
import type { ChatState } from "./chat-state.ts";

const disk = vi.hoisted(() => ({ slowPlanningMs: 0, writes: [] as Promise<void>[] }));

vi.mock("./chat-state.ts", async (load) => {
  const real = await load<typeof import("./chat-state.ts")>();
  return {
    ...real,
    writeChatState: (sessionDir: string, state: ChatState) => {
      // As the real one: the state is taken as it is when the write is asked for.
      const taken = structuredClone(state);
      const written = (async () => {
        if (taken.planning && disk.slowPlanningMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, disk.slowPlanningMs));
        }
        await real.writeChatState(sessionDir, taken);
      })();
      disk.writes.push(written.catch(() => {}));
      return written;
    },
  };
});

let h: ChatHarness;
afterEach(async () => {
  disk.slowPlanningMs = 0;
  // A write still on its way must not find its folder gone.
  await Promise.all(disk.writes);
  disk.writes.length = 0;
  expect(h.problems).toEqual([]);
  await h.close();
});

const keptOf = async (dawgId: string, sessionId: string) =>
  JSON.parse(await readFile(h.of(dawgId, "chats", sessionId, "chat.json"), "utf8")) as ChatState;

describe("what a chat keeps beside its transcript", () => {
  it("is on disk when the chat is closed, so one that plans by itself still does when it opens again", async () => {
    h = await startChats(
      [
        toolCall("EnterPlanMode", {}),
        toolCall("ExitPlanMode", { plan: "1. Sort." }),
        text("Sorted."),
      ],
      { engine: { capabilities: {} } },
    );
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    // Several times what the chat takes from going into plan mode to being closed.
    disk.slowPlanningMs = 300;
    void chat.prompt(say("Sort my notes, with care"));
    await h.waitFor((e) => e.event === "plan.proposed" && e.payload.sessionId === chat.id);
    expect(chat.mode).toBe("plan");
    await h.engine.close();
    expect((await keptOf(id, chat.id)).planning).toBe(true);

    const again = h.newEngine();
    await again.dawgs.store.update(id, { mode: "acceptEdits" });
    const back = await again.chats.open(id, MAIN);
    expect([back.mode, back.status]).toEqual(["plan", "waiting"]);
  });

  it("is the newest of it, when an older write is slow to land", async () => {
    h = await startChats([text("Yes.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    // Its first message: from now on its state is kept.
    await chat.run(say("Hello"));
    const role = chat.dawg;
    if (role === null) throw new Error("The chat has no dawg.");
    disk.slowPlanningMs = 200;
    // That it plans by itself, which the disk is slow to take; then, with that write on its way,
    // that it does not any more.
    const before = disk.writes.length;
    void role.setPlanning(true);
    await vi.waitFor(() => expect(disk.writes.length).toBeGreaterThan(before));
    await role.setPlanning(false);
    await Promise.all(disk.writes);
    expect((await keptOf(id, chat.id)).planning).toBe(false);
  });
});
