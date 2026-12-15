/**
 * Phase 6, milestone 2: the mode belongs to the dawg. Whoever changes it, and wherever, the record
 * and every chat with the dawg have the same one; only a chat that planned by itself is in plan
 * mode alone, until the person answers its plan. And what the roster says while chats work.
 */
import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { Dawg, RosterEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionRuntime } from "../runtime/session.ts";
import { type ChatHarness, MAIN, NEW, say, startChats } from "./__fixtures__/chats.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const answering = { engine: { capabilities: {} } };
const recordMode = async (id: string) => (await h.engine.dawgs.store.get(id)).record.mode;
const requestOf = async (chat: SessionRuntime, event: "permission.requested" | "plan.proposed") => {
  const { payload } = await h.waitFor((e) => e.event === event && e.payload.sessionId === chat.id);
  const request = payload.request as { requestId: string } | undefined;
  return String(request?.requestId ?? payload.requestId);
};

describe("a dawg's mode", () => {
  it("is every chat's, whether it is changed in a chat or for the dawg", async () => {
    h = await startChats([text("Yes."), text("Yes.")]);
    const id = await h.make();
    const one = await h.engine.chats.open(id, MAIN);
    const two = await h.engine.chats.open(id, NEW);
    await one.run(say("Hello"));
    expect(await h.engine.setMode(one, "acceptEdits")).toBe("acceptEdits");
    expect([one.mode, two.mode, await recordMode(id)]).toEqual(Array(3).fill("acceptEdits"));
    expect(h.ofType(two.id, "session.updated").at(-1)?.payload).toMatchObject({
      mode: "acceptEdits",
      changed: ["mode"],
    });
    await h.engine.dawgs.store.update(id, { mode: "dontAsk" });
    h.engine.chats.modeChanged(id, "dontAsk");
    expect([one.mode, two.mode]).toEqual(["dontAsk", "dontAsk"]);

    // Changed by another process: this one's chats have it from their next turn.
    const other = h.newEngine();
    await other.dawgs.store.update(id, { mode: "acceptEdits" });
    await one.run(say("And now?"));
    expect(one.mode).toBe("acceptEdits");
    expect(JSON.stringify(h.bodies().at(-1)?.messages)).toContain("mode is now acceptEdits");
    // And a chat opened later, whatever mode it was left in.
    await two.close();
    expect((await h.engine.resumeSession(two.id)).mode).toBe("acceptEdits");
  });

  it("is never bypassPermissions, by any way to ask for it", async () => {
    h = await startChats(
      [toolCall("ExitPlanMode", { plan: "1. Wait." }), text("Right.")],
      answering,
    );
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await expect(h.engine.setMode(chat, "bypassPermissions")).rejects.toThrow(
      "Rex never works in bypassPermissions mode.",
    );
    expect(() => chat.setMode("bypassPermissions")).toThrow();
    await h.engine.setMode(chat, "plan");
    const turn = chat.run(say("Plan it"));
    const requestId = await requestOf(chat, "plan.proposed");
    chat.respondPlan(requestId, { decision: "approve", mode: "bypassPermissions" });
    await turn;
    expect([chat.mode, await recordMode(id)]).toEqual(["default", "default"]);
  });

  it("is not changed by a hook", async () => {
    // A call that asks in a dawg's chat with or without its sandbox (milestone 3): a host it was
    // not granted. The person's hook answers yes and asks for another mode; neither counts.
    h = await startChats(
      [toolCall("WebFetch", { url: "https://example.com/", prompt: "Read it" }), text("Done.")],
      answering,
    );
    const decision = {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
        },
      },
    };
    const command = `echo '${JSON.stringify(decision)}'`;
    const hooks = { PermissionRequest: [{ hooks: [{ type: "command", command }] }] };
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(path.join(h.home, ".dawg", "settings.json"), JSON.stringify({ hooks }));
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    const turn = chat.run(say("Read the page"));
    // The person is still asked, and says no: nothing is fetched.
    chat.respondPermission(await requestOf(chat, "permission.requested"), { behavior: "deny" });
    await turn;
    expect(h.ofType(chat.id, "tool.finished")[0]?.payload.outcome).toBe("denied");
    expect([chat.mode, await recordMode(id)]).toEqual(["default", "default"]);
  });

  it("stays the dawg's while one chat plans by itself, across a restart, until it is answered", async () => {
    h = await startChats(
      [
        toolCall("EnterPlanMode", {}),
        toolCall("ExitPlanMode", { plan: "1. Sort." }),
        text("Sorted."),
      ],
      answering,
    );
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    const beside = await h.engine.chats.open(id, NEW);
    void chat.prompt(say("Sort my notes, with care"));
    await requestOf(chat, "plan.proposed");
    expect([chat.mode, beside.mode, await recordMode(id)]).toEqual(["plan", "default", "default"]);
    await h.engine.close();

    // What the person chose for the dawg meanwhile is what the plan ends in.
    const again = h.newEngine();
    await again.dawgs.store.update(id, { mode: "acceptEdits" });
    const back = await again.chats.open(id, MAIN);
    expect([back.mode, back.status]).toEqual(["plan", "waiting"]);
    const [ask] = back.pending();
    if (ask?.kind !== "plan") throw new Error("No plan waits.");
    expect(ask.modeBeforePlan).toBe("default");
    back.respondPlan(ask.requestId, { decision: "approve" });
    await back.waitForIdle();
    expect([back.mode, await recordMode(id)]).toEqual(["acceptEdits", "acceptEdits"]);
  });

  it("is the one the person names with a plan, in every chat", async () => {
    h = await startChats(
      [toolCall("ExitPlanMode", { plan: "1. Sort." }), text("Sorted.")],
      answering,
    );
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    const beside = await h.engine.chats.open(id, NEW);
    await h.engine.setMode(beside, "plan");
    expect(chat.mode).toBe("plan");
    const turn = chat.run(say("Sort my notes"));
    const requestId = await requestOf(chat, "plan.proposed");
    chat.respondPlan(requestId, { decision: "approve", mode: "acceptEdits" });
    await turn;
    const modes = [chat.mode, beside.mode, await recordMode(id)];
    expect(modes).toEqual(Array(3).fill("acceptEdits"));
  });
});

describe("the roster while chats work", () => {
  it("says what a dawg does and needs, once each, and that it rests", async () => {
    h = await startChats(
      [
        toolCall("Read", { file_path: "notes.md" }),
        // Milestone 3: a command the sandbox holds runs unasked; one on a protected name asks.
        toolCall("Bash", { command: "rm -rf .git/secret-name" }),
        text("Done."),
      ],
      answering,
    );
    const id = await h.make();
    const scout = await h.make({ name: "Scout" });
    const told: RosterEvent[] = [];
    const { stop } = await h.engine.dawgs.watch((event) => told.push(event));
    const states = (dawgId = id) =>
      told.flatMap((event) =>
        event.event === "dawg.updated" && event.payload.dawgId === dawgId
          ? [[event.payload.dawg?.state, event.payload.dawg?.stateDetail]]
          : [],
      );
    const chat = await h.engine.chats.open(id, MAIN);
    const turn = chat.run(say("Read my notes"));
    const requestId = await requestOf(chat, "permission.requested");
    await vi.waitFor(() => expect(states().at(-1)).toEqual(["needs-you", "run a command"]));
    const { dawg } = { dawg: h.engine.dawgs.show(await h.engine.dawgs.store.get(id)) };
    expect(dawg).toMatchObject({ state: "needs-you", stateDetail: "run a command" });
    chat.respondPermission(requestId, { behavior: "deny" });
    await turn;
    await vi.waitFor(() => expect(states().at(-1)).toEqual(["resting", null]));
    // A step may be over before anybody could be told of it, but none is told twice.
    const seen = states().map((state) => JSON.stringify(state));
    for (const [i, state] of seen.entries()) expect(state).not.toBe(seen[i - 1]);
    // Never what a command or a file says, only what is being done.
    expect(JSON.stringify(told)).not.toContain("secret-name");
    expect(states(scout)).toEqual([]);
    stop();
  });

  it("still says what a chat waits for after a relaunch, until it is answered elsewhere", async () => {
    // Milestone 3: a protected name, since a command the sandbox holds runs unasked.
    h = await startChats(
      [toolCall("Bash", { command: "touch .mcp.json" }), text("Done.")],
      answering,
    );
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    void chat.prompt(say("Say hi"));
    await requestOf(chat, "permission.requested");
    await h.engine.close();

    const again = h.newEngine();
    const told: (Dawg | null)[] = [];
    const { answer, stop } = await again.dawgs.watch((event) => {
      if (event.event === "dawg.updated") told.push(event.payload.dawg);
    });
    expect(answer.dawgs[0]).toMatchObject({ state: "needs-you", stateDetail: "allow something" });
    expect((await again.dawgs.list()).dawgs[0]?.state).toBe("needs-you");
    // Another process opens it, so it is that one's to say, and answers it.
    const terminal = h.newEngine();
    const there = await terminal.chats.open(id, MAIN);
    const [ask] = there.pending();
    if (ask?.kind !== "permission") throw new Error("Nothing waits.");
    there.respondPermission(ask.request.requestId, { behavior: "deny" });
    await there.waitForIdle();
    await terminal.close();
    await vi.waitFor(() => expect(told.at(-1)?.state).toBe("resting"), { timeout: 10_000 });
    stop();
  });

  it("waits on nothing another program left in a chat's folder", async () => {
    h = await startChats([text("Yes.")]);
    const id = await h.make();
    const chat = await h.engine.chats.open(id, MAIN);
    await chat.run(say("Hello"));
    await chat.close();
    const sidecar = h.of(id, "chats", chat.id, "runtime.json");
    await rm(sidecar);
    execFileSync("mkfifo", [sidecar]);
    const { answer, stop } = await h.newEngine().dawgs.watch(() => {});
    expect(answer.dawgs[0]?.state).toBe("resting");
    stop();
  });

  it("puts a paused dawg back to paused when its chat is done", async () => {
    // Milestone 3: a protected name, since a command the sandbox holds runs unasked.
    h = await startChats(
      [toolCall("Bash", { command: "touch .mcp.json" }), text("No.")],
      answering,
    );
    const id = await h.make();
    await h.engine.dawgs.store.update(id, { paused: true });
    const chat = await h.engine.chats.open(id, MAIN);
    const states: string[] = [];
    const { stop } = await h.engine.dawgs.watch((event) => {
      if (event.event === "dawg.updated") states.push(event.payload.dawg?.state ?? "");
    });
    const turn = chat.run(say("Hello"));
    const requestId = await requestOf(chat, "permission.requested");
    await vi.waitFor(() => expect(states.at(-1)).toBe("needs-you"));
    chat.respondPermission(requestId, { behavior: "deny" });
    await turn;
    await vi.waitFor(() => expect(states.at(-1)).toBe("paused"));
    stop();
  });
});
