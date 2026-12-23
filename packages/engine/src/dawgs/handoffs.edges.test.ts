/**
 * Phase 6, milestone 6: the edges of handoffs that wait. Where DawgList and DawgSend are offered
 * and where not; what is refused in words; the wait in line and an ask nobody answers; stopping a
 * handoff; the roster's lines; a run read back while it works and after.
 */
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { personMessages } from "../permissions/auto/input.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { type ChatHarness, MAIN, say, startChats, toolsOf } from "./__fixtures__/chats.ts";
import {
  askedIn,
  bodiesOf,
  grantHandoffs,
  handoffsIn,
  laneFor,
  makeTeam,
  resultIn,
} from "./__fixtures__/handoffs.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

describe("where the tools are", () => {
  it("are a dawg's chat's and its runs', never a coding session's or a subagent's", async () => {
    h = await startChats();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(h, "scout", "scout", text("Found."));
    h.mock.addLane("helper", {
      match: { system: "You are a Dawg Code subagent" },
      replies: [text("A helper's answer.")],
    });
    h.mock.addReplies(
      toolCall("Agent", {
        description: "Look",
        prompt: "Look around.",
        subagent_type: "general-purpose",
      }),
      toolCall("DawgSend", { to: "scout", message: "Find it." }),
      text("Done."),
      text("Coding."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    const [toRex] = bodiesOf(h, "rex");
    expect(toolsOf(toRex)).toEqual(expect.arrayContaining(["DawgList", "DawgSend"]));
    const [toScout] = bodiesOf(h, "scout");
    // A run has them too, so its start is its chats': whether it may use them is the chain's to say.
    expect(toolsOf(toScout)).toEqual(expect.arrayContaining(["DawgList", "DawgSend"]));
    const helper = h.mock.chatRequests
      .map((r) => r.body as { tools?: { function: { name: string } }[]; messages: unknown[] })
      .find((body) => JSON.stringify(body.messages[0]).includes("You are a Dawg Code subagent"));
    expect(helper).toBeDefined();
    expect(helper?.tools?.map((tool) => tool.function.name)).not.toContain("DawgSend");

    const coding = await h.engine.createSession({ cwd: h.project });
    await coding.run(say("Code."));
    const last = h.mock.chatRequests.at(-1)?.body as { tools?: { function: { name: string } }[] };
    expect(last.tools?.map((tool) => tool.function.name) ?? []).not.toContain("DawgSend");
    expect(last.tools?.map((tool) => tool.function.name) ?? []).not.toContain("DawgList");
  });

  it("refuses a fork of a chat, which keeps its parent's tools for its cache", async () => {
    h = await startChats();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    h.mock.addLane("fork", {
      match: { lastUser: "You are a fork" },
      replies: [toolCall("DawgSend", { to: "scout", message: "From the fork." }), text("Refused.")],
    });
    h.mock.addReplies(
      toolCall("Agent", { description: "Side task", prompt: "Hand it on.", subagent_type: "fork" }),
      text("Done."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    const fork = h.events.find(
      (e) =>
        e.event === "tool.finished" &&
        e.payload.sessionId !== chat.id &&
        e.payload.toolName === "DawgSend",
    );
    expect(JSON.stringify(fork?.payload)).toContain("Only a dawg hands work to its teammates");
    expect(handoffsIn(h, chat.id)).toEqual([]);
  });
});

describe("what is refused in words", () => {
  it("lists the team, and refuses what cannot be handed over", async () => {
    h = await startChats();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    h.mock.addReplies(
      {
        toolCalls: [
          { id: "list", name: "DawgList", arguments: {} },
          { id: "self", name: "DawgSend", arguments: { to: "rex", message: "Me." } },
          { id: "none", name: "DawgSend", arguments: { to: "@nobody", message: "Who?" } },
          {
            id: "later",
            name: "DawgSend",
            arguments: { to: "scout", message: "Later.", wait: false },
          },
          { id: "empty", name: "DawgSend", arguments: { to: "scout", message: "  " } },
        ],
      },
      text("Done."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    const listed = resultIn(h, chat.id, "list");
    expect(listed).toContain(
      "@scout: Scout, Researcher. Finds things. Now free; you may hand it work.",
    );
    expect(listed).toContain(
      "@biscuit: Biscuit, Writer. Writes things. Now free; the person is asked first.",
    );
    expect(listed).not.toContain("@rex");
    expect(resultIn(h, chat.id, "self")).toContain("That is you.");
    expect(resultIn(h, chat.id, "none")).toContain(
      "There is no teammate @nobody. Your teammates are @scout, @biscuit.",
    );
    // Milestone 14: one that does not wait is left in the teammate's inbox, its row the only one.
    expect(resultIn(h, chat.id, "later")).toContain("Handed to Scout (@scout) without waiting");
    expect(resultIn(h, chat.id, "empty")).toContain("the message is empty");
    expect(handoffsIn(h, chat.id).map((info) => info.toolCallId)).toEqual(["later"]);
  });

  it("hands nothing over in plan mode", async () => {
    h = await startChats();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    await h.engine.dawgs.store.update(rex, { mode: "plan" });
    h.mock.addReplies(toolCall("DawgSend", { to: "scout", message: "Do it." }), text("Planned."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Plan it."));
    expect(resultIn(h, chat.id)).toContain("In plan mode you only read and plan.");
    expect(handoffsIn(h, chat.id)).toEqual([]);
  });
});

describe("waiting", () => {
  it("returns a handoff still in line at the limit to its sender", async () => {
    h = await startChats([], { engine: { limits: { handoffWaitMs: 300 } } });
    const { rex, scout, biscuit } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    await grantHandoffs(h, biscuit, scout);
    // Scout's first run answers only after the second has waited past its limit.
    laneFor(h, "scout", "scout", { text: "Slow answer.", pacing: { firstEventDelayMs: 4000 } });
    h.mock.addLane("rex", {
      match: { system: "(@rex). Your role" },
      replies: [toolCall("DawgSend", { to: "scout", message: "First." }), text("Rex done.")],
    });
    h.mock.addLane("biscuit", {
      match: { system: "(@biscuit). Your role" },
      replies: [toolCall("DawgSend", { to: "scout", message: "Second." }), text("Biscuit done.")],
    });
    const first = await h.engine.chats.open(rex, MAIN);
    const second = await h.engine.chats.open(biscuit, MAIN);
    await first.prompt(say("Go."));
    // Scout is at work for Rex before Biscuit asks.
    await h.waitFor(
      (e) =>
        e.event === "subagent.updated" &&
        e.payload.sessionId === first.id &&
        (e.payload.agent as { status?: string }).status === "running",
    );
    await second.run(say("Go too."));
    expect(resultIn(h, second.id)).toContain(
      "Scout was still busy with earlier work after 0 minutes",
    );
    expect(handoffsIn(h, second.id)[0]).toMatchObject({ status: "failed" });
    await first.waitForIdle();
    expect(handoffsIn(h, first.id)[0]).toMatchObject({
      status: "completed",
      result: "Slow answer.",
    });
  });

  it("refuses an ask of a run that nobody answers in time, and the run goes on", async () => {
    h = await startChats([], {
      engine: { capabilities: { permissionPrompts: true }, limits: { handoffWaitMs: 300 } },
    });
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(
      h,
      "scout",
      "scout",
      toolCall("Write", { file_path: `${h.project}/out.md`, content: "x" }),
      text("Nobody answered, so I left it."),
    );
    h.mock.addReplies(toolCall("DawgSend", { to: "scout", message: "Write it." }), text("Ok."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.prompt(say("Go."));
    const ask = await askedIn(h, chat.id);
    expect(ask.askedBy?.name).toBe("Scout");
    await chat.waitForIdle();
    const run = handoffsIn(h, chat.id)[0]?.sessionId as string;
    expect(resultIn(h, run)).toContain("nobody answered it within");
    // The card went with it, unanswered.
    const resolved = h.ofType(chat.id, "request.resolved").at(-1);
    expect(resolved?.payload).toMatchObject({ requestId: ask.requestId, outcome: "cancelled" });
    expect(handoffsIn(h, chat.id)[0]).toMatchObject({
      status: "completed",
      result: "Nobody answered, so I left it.",
    });
  });
});

describe("while it works", () => {
  it("can be stopped, and the sender hears so", async () => {
    h = await startChats();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(h, "scout", "scout", { text: "Never seen.", pacing: { firstEventDelayMs: 30_000 } });
    h.mock.addReplies(toolCall("DawgSend", { to: "scout", message: "Take long." }), text("Ok."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.prompt(say("Go."));
    const running = await h.waitFor(
      (e) =>
        e.event === "subagent.updated" &&
        e.payload.sessionId === chat.id &&
        (e.payload.agent as { status?: string }).status === "running",
    );
    const runId = (running.payload.agent as { sessionId: string }).sessionId;
    await h.waitFor((e) => e.event === "turn.started" && e.payload.sessionId === runId);
    // While it works the roster says whom each works for, or waits on.
    const team = await h.engine.chats.team();
    expect(team.find((d) => d.id === scout)).toMatchObject({
      state: "working",
      stateDetail: "Working for Rex",
    });
    expect(team.find((d) => d.id === rex)).toMatchObject({ stateDetail: "Waiting for Scout" });
    // And the run reads back as it goes.
    const live = await h.engine.replay(runId, 0);
    expect(live.events.map((e) => e.event)).toContain("turn.started");
    const agentId = (running.payload.agent as { agentId: string }).agentId;
    expect(chat.handoffs?.stop(agentId)).toBe(true);
    await chat.waitForIdle();
    expect(resultIn(h, chat.id)).toContain("Scout was stopped before it finished.");
    expect(handoffsIn(h, chat.id)[0]?.status).toBe("stopped");
    // Read back from its folder once it is closed, and still nobody's to open.
    const stored = await h.engine.replay(runId, 0);
    const started = stored.events.find((e) => e.event === "turn.started") as LoggedEvent;
    expect(started.payload.dawgRun).toMatchObject({ cause: "handoff", from: { name: "Rex" } });
    await expect(h.engine.resumeSession(runId)).rejects.toThrow();
    // Its message is no word of the person's to auto mode's check.
    expect(personMessages(stored.events)).toEqual([]);
    const after = await h.engine.chats.team();
    expect(after.find((d) => d.id === scout)?.state).toBe("resting");
  });
});
