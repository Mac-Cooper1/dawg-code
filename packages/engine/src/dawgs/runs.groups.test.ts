/**
 * Phase 6, milestone 12, with group chats: a member's turn is under its dawg's limits of minutes
 * and tokens in a turn, as a handoff's run is. It is the person's own turn, bounded by the group
 * chat's limits, so it is no run: it leaves no report and is in no day's count.
 */
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { lane, makeGroup, talk, turns } from "./__fixtures__/groups.ts";
import { activityOf, startRuns } from "./__fixtures__/runs.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

describe("a member's turn in a group chat", () => {
  it("stops at its dawg's tokens in a turn, and the group chat says why", async () => {
    h = await startRuns();
    const { chat, rex } = await makeGroup(h);
    await h.engine.dawgs.store.update(rex, { budgets: { tokensPerRun: 100 } });
    lane(h, "rex", {
      text: "A very long answer.",
      usage: { promptTokens: 500, completionTokens: 10, cachedTokens: 0 },
    });
    await talk(h, chat, "How is the release?");
    const [turn] = turns(h, chat);
    expect(turn?.status).toBe("failed");
    expect(turn?.error?.message).toContain("100 tokens in a run");
    // No run: no report, and nothing for the day's count.
    expect(await activityOf(h, rex)).toEqual([]);
  });

  it("does not start while its dawg's limits cannot be read, and says why (last check)", async () => {
    h = await startRuns();
    const { chat } = await makeGroup(h);
    h.engine.chats.meterTurn = async () => {
      throw new Error("the record could not be read");
    };
    lane(h, "rex", text("Never said."));
    await talk(h, chat, "How is the release?");
    const [turn] = turns(h, chat);
    expect(turn?.status).toBe("failed");
    expect(turn?.error?.message).toContain("its limits on a turn could not be read");
    expect(h.mock.chatRequests).toHaveLength(0);
  });

  it("is not measured against anything else of a run's", async () => {
    h = await startRuns();
    const { chat, rex } = await makeGroup(h);
    await h.engine.dawgs.store.update(rex, { budgets: { runsPerDay: 1, minutesPerDay: 1 } });
    lane(h, "rex", text("On track."), text("Still on track."));
    await talk(h, chat, "How is the release?");
    await talk(h, chat, "And now?");
    expect(turns(h, chat).map((turn) => turn.status)).toEqual(["completed", "completed"]);
  });
});
