/**
 * Phase 6, milestone 12: the budgets cover every run, a handoff's that its sender waits for
 * included: it is refused while the teammate's day or home is over a limit, stopped at its minutes
 * or tokens, and leaves a report in the teammate's activity.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { MAIN, say } from "./__fixtures__/chats.ts";
import { askedIn, grantHandoffs, laneFor, makeTeam, resultIn } from "./__fixtures__/handoffs.ts";
import { activityOf, startRuns } from "./__fixtures__/runs.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const send = (to: string, message: string) => ({
  toolCalls: [{ id: `send-${to}`, name: "DawgSend", arguments: { to, message } }],
});

describe("a handoff's run", () => {
  it("leaves a report in the teammate's activity, saying who sent it", async () => {
    h = await startRuns();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(h, "scout", "scout", text("Nine changes."));
    laneFor(h, "rex", "rex", send("scout", "Find every change."), text("Scout is done."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Get the changes."));
    const [line] = await activityOf(h, scout);
    expect(line?.run).toEqual({
      cause: "handoff",
      from: { id: rex, name: "Rex", handle: "rex", sessionId: chat.id },
    });
    expect(line?.report).toMatchObject({ outcome: "finished", answer: "Nine changes." });
    expect(line?.asked).toBe("Find every change.");
    expect(await activityOf(h, rex)).toEqual([]);
  });

  it("is refused while the teammate's day is spent, or its home is full", async () => {
    h = await startRuns();
    const { rex, scout, biscuit } = await makeTeam(h);
    await grantHandoffs(h, rex, scout, biscuit);
    await h.engine.dawgs.store.update(scout, { budgets: { runsPerDay: 1 } });
    await h.engine.dawgs.store.update(biscuit, { budgets: { homeBytes: 1000 } });
    await mkdir(h.of(biscuit, "home"), { recursive: true });
    await writeFile(h.of(biscuit, "home", "big.bin"), Buffer.alloc(64 * 1024, 1));
    laneFor(h, "scout", "scout", text("First."));
    laneFor(
      h,
      "rex",
      "rex",
      send("scout", "One."),
      text("Asked once."),
      send("scout", "Two."),
      text("Asked twice."),
      send("biscuit", "Write it."),
      text("Asked Biscuit."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Once."));
    await chat.run(say("Twice."));
    const refused = h
      .ofType(chat.id, "tool.finished")
      .map((e) => JSON.stringify(e.payload))
      .filter((p) => p.includes("cannot take work now"));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain("its 1 run today");
    await chat.run(say("Biscuit."));
    expect(resultIn(h, chat.id, "send-biscuit")).toContain("over its limit of 1000 bytes");
    // Neither refused handoff ran, nor left a report.
    expect(await activityOf(h, scout)).toHaveLength(1);
    expect(await activityOf(h, biscuit)).toEqual([]);
  });

  it("is not charged the minutes the person takes to answer its ask (review)", async () => {
    h = await startRuns();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    await h.engine.dawgs.store.update(scout, { budgets: { minutesPerRun: 30 } });
    laneFor(
      h,
      "scout",
      "scout",
      toolCall("Write", { file_path: path.join(h.project, "notes.md"), content: "x\n" }),
      text("Wrote the notes."),
    );
    laneFor(h, "rex", "rex", send("scout", "Write the notes."), text("Back."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.prompt(say("Get Scout to write the notes."));
    const request = await askedIn(h, chat.id);
    // The person takes 45 minutes to answer, within the wait of 60.
    h.advanceClock(45 * 60_000);
    chat.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
    await chat.waitForIdle();
    const [line] = await activityOf(h, scout);
    expect(line?.report).toMatchObject({ outcome: "finished", answer: "Wrote the notes." });
    expect(line?.report.workMs).toBeLessThan(60_000);
  });

  it("is not refused for Dawgs settings that cannot be read, the person watching (second look)", async () => {
    h = await startRuns();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    await writeFile(path.join(h.storeRoot, "dawgs", "settings.json"), "{");
    laneFor(h, "scout", "scout", text("Found it."));
    laneFor(h, "rex", "rex", send("scout", "Find it."), text("Back."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Ask Scout."));
    expect(resultIn(h, chat.id, "send-scout")).toContain("Found it.");
    const [line] = await activityOf(h, scout);
    expect(line?.report.outcome).toBe("finished");
  });

  it("is stopped at the teammate's tokens, and the sender is told why", async () => {
    h = await startRuns();
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    await h.engine.dawgs.store.update(scout, { budgets: { tokensPerRun: 100 } });
    laneFor(h, "scout", "scout", {
      text: "A long answer.",
      usage: { promptTokens: 500, completionTokens: 10, cachedTokens: 0 },
    });
    laneFor(h, "rex", "rex", send("scout", "Read it all."), text("Scout stopped."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Read."));
    const [line] = await activityOf(h, scout);
    expect(line?.report).toMatchObject({ outcome: "limit", limit: "tokensPerRun", tokens: 510 });
    expect(resultIn(h, chat.id, "send-scout")).toContain("100 tokens in a run");
  });
});
