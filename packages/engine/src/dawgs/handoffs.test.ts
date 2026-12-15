/**
 * Phase 6, milestone 6: handoffs that wait, whole, against the scripted model. A dawg hands work to
 * two teammates and brings back both answers; each run is the teammate's own, and nothing of the
 * sender's is lent.
 */
import { readdir, readFile } from "node:fs/promises";
import { text, toolCall } from "@dawg/mock-model";
import type { SubagentInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { LoggedEvent } from "../runtime/event-log.ts";
import {
  type Body,
  type ChatHarness,
  MAIN,
  say,
  startChats,
  systemOf,
} from "./__fixtures__/chats.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

/** The requests whose system message is this dawg's. */
function bodiesOf(handle: string): Body[] {
  return h.mock.chatRequests
    .map((r) => r.body as unknown as Body)
    .filter(
      (body) => systemOf(body).includes(`(@${handle})`) && systemOf(body).includes(`You are `),
    )
    .filter((body) => new RegExp(`You are [^\\n]+ \\(@${handle}\\)`).test(systemOf(body)));
}

function handoffs(sessionId: string): SubagentInfo[] {
  const latest = new Map<string, SubagentInfo>();
  for (const event of h.ofType(sessionId, "subagent.updated")) {
    const info = (event.payload as unknown as { agent: SubagentInfo }).agent;
    if (info.dawg !== undefined) latest.set(info.agentId, info);
  }
  return [...latest.values()];
}

function resultOf(sessionId: string, callId: string): string {
  const finished = h
    .ofType(sessionId, "tool.finished")
    .find((e) => (e.payload as { toolCallId?: string }).toolCallId === callId);
  const content = (finished?.payload as { content?: { text?: string }[] } | undefined)?.content;
  return (content ?? []).map((part) => part.text ?? "").join("\n");
}

async function team() {
  const rex = await h.make({ name: "Rex", role: "Lead", description: "Splits the work." });
  const scout = await h.make({ name: "Scout", role: "Researcher", description: "Finds things." });
  const biscuit = await h.make({ name: "Biscuit", role: "Writer", description: "Writes things." });
  await h.engine.dawgs.store.setInstructions(rex, "Rex's own rule: always sign as R.");
  await h.engine.dawgs.store.setInstructions(scout, "Scout's own rule: cite every source.");
  await h.engine.dawgs.store.setInstructions(biscuit, "Biscuit's own rule: past tense only.");
  return { rex, scout, biscuit };
}

async function grant(from: string, ...to: string[]) {
  await h.engine.dawgs.store.confine(from, (record) => ({
    grants: { ...record.grants, dawgs: to },
  }));
}

describe("a handoff that waits", () => {
  it("brings back two teammates' answers, each from a run of the teammate's own", async () => {
    h = await startChats();
    const { rex, scout, biscuit } = await team();
    await grant(rex, scout, biscuit);
    await h.engine.dawgs.store.update(biscuit, { mode: "acceptEdits" });
    h.mock.addLane("scout", {
      match: { system: "You are Scout (@scout)" },
      replies: [
        toolCall("Write", { file_path: "found.md", content: "Nine changes.\n" }),
        text("Nine changes people will notice."),
      ],
    });
    h.mock.addLane("biscuit", {
      match: { system: "You are Biscuit (@biscuit)" },
      replies: [text("One page, in the past tense.")],
    });
    h.mock.addReplies(
      {
        toolCalls: [
          {
            id: "send-scout",
            name: "DawgSend",
            arguments: { to: "@scout", message: "Find every change." },
          },
          {
            id: "send-biscuit",
            name: "DawgSend",
            arguments: { to: "biscuit", message: "Write the notes." },
          },
        ],
      },
      text("Both are back."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    const outcome = await chat.run(say("Get the notes ready."));
    expect(outcome.finalText).toBe("Both are back.");

    // The answers are the call's results, labelled as a teammate's words.
    const fromScout = resultOf(chat.id, "send-scout");
    expect(fromScout).toContain("Scout (@scout) answered:");
    expect(fromScout).toContain("Nine changes people will notice.");
    expect(fromScout).toContain("not the person's");
    expect(resultOf(chat.id, "send-biscuit")).toContain("One page, in the past tense.");

    // Each is listed in Rex's chat as a handoff, with its run.
    const listed = handoffs(chat.id);
    expect(listed.map((info) => [info.dawg?.name, info.status])).toEqual([
      ["Scout", "completed"],
      ["Biscuit", "completed"],
    ]);
    expect(listed[0]?.dawg).toMatchObject({ id: scout, from: { id: rex, name: "Rex" } });
    expect(listed[0]?.result).toBe("Nine changes people will notice.");

    // The runs are the teammates' own: in their folders, with their instructions and modes.
    const [scoutRun, biscuitRun] = listed.map((info) => info.sessionId);
    expect(await readdir(h.of(scout, "runs"))).toContain(`${scoutRun}.jsonl`);
    expect(await readdir(h.of(biscuit, "runs"))).toContain(`${biscuitRun}.jsonl`);
    const meta = JSON.parse(
      (await readFile(h.of(scout, "runs", `${scoutRun}.jsonl`), "utf8")).split("\n")[0] ?? "",
    );
    expect(meta.dawg).toEqual({ id: scout, kind: "run" });
    const [toScout] = bodiesOf("scout");
    expect(systemOf(toScout)).toContain("Scout's own rule: cite every source.");
    expect(systemOf(toScout)).not.toContain("Rex's own rule");
    expect(systemOf(toScout)).toContain(h.of(scout, "home"));
    expect(systemOf(toScout)).not.toContain(h.of(rex, "home"));
    expect(systemOf(bodiesOf("biscuit")[0])).toContain("Biscuit's own rule: past tense only.");
    // What Scout wrote is in its home, not Rex's.
    expect(await readFile(h.of(scout, "home", "found.md"), "utf8")).toBe("Nine changes.\n");
    expect(await readdir(h.of(rex, "home"))).not.toContain("found.md");
    const modes = h.events
      .filter((e) => e.event === "session.updated" || e.event === "session.status")
      .filter((e) => e.payload.sessionId === biscuitRun);
    expect(modes.length).toBeGreaterThan(0);

    // The run's turn says who sent it, and its message is not the person's.
    const started = h.ofType(scoutRun as string, "turn.started")[0] as LoggedEvent;
    expect(started.payload.dawgRun).toEqual({
      cause: "handoff",
      from: { id: rex, name: "Rex", sessionId: chat.id },
    });
    const told = JSON.stringify(toScout?.messages);
    expect(told).toContain("The next message is from Rex (@rex), another dawg on your team");
    expect(told).toContain("Find every change.");
    // Rex's prompt names its teammates, and that it may hand them work.
    const toRex = bodiesOf("rex")[0];
    expect(systemOf(toRex)).toContain("# Your teammates");
    expect(systemOf(toRex)).toContain(
      "- @scout: Scout, Researcher. Finds things. You may hand it work.",
    );
  });
});
