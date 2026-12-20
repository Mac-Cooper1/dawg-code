/**
 * Phase 6, milestone 19 (review): a message its sender takes back out of an inbox, only where nobody
 * runs it: under the inbox's lock, or beside another process at work on a message of its own.
 */
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type ChatHarness, startChats } from "./__fixtures__/chats.ts";
import { DawgInbox } from "./inbox.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

async function start() {
  h = await startChats();
  const rex = await h.make();
  const inbox = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
  const leave = async (message: string) =>
    (await inbox.leave(rex, message, { cause: "send", from: null })).id;
  const there = async () => (await inbox.waiting(rex)).map(({ id }) => id);
  const mark = (id: string) =>
    inbox.markStarted(rex, id, { sessionId: "s-1", startedAt: 1, workMs: 0 });
  return { rex, inbox, leave, there, mark };
}

describe("a message taken back", () => {
  it("goes when nobody has the inbox, and lets go of it", async () => {
    const { rex, inbox, leave, there } = await start();
    const [one, two] = [await leave("One."), await leave("Two.")];
    expect(await inbox.takeBack(rex, one)).toBe("taken");
    expect(await there()).toEqual([two]);
    // It is gone: nobody took it back twice. And another message still runs.
    expect(await inbox.takeBack(rex, one)).toBe("started");
    h.mock.addReplies(text("Done."));
    expect(await h.engine.runner.runOne(rex, two)).toMatchObject({ kind: "ended" });
  });

  it("stays once it has started, whether anybody runs it now or not", async () => {
    const { rex, inbox, leave, there, mark } = await start();
    const one = await leave("One.");
    await mark(one);
    expect(await inbox.takeBack(rex, one)).toBe("started");
    const hold = await inbox.hold(rex);
    expect(await inbox.takeBack(rex, one)).toBe("started");
    await hold?.release();
    expect(await there()).toEqual([one]);
  });

  it("goes while another is at work there on its own, and not before that is known", async () => {
    const { rex, inbox, leave, there, mark } = await start();
    const [theirs, mine] = [await leave("Theirs."), await leave("Mine.")];
    const hold = await inbox.hold(rex);
    // Whoever has the inbox may be starting mine.
    expect(await inbox.takeBack(rex, mine)).toBe("unsure");
    expect(await there()).toEqual([theirs, mine]);
    await mark(theirs);
    expect(await inbox.takeBack(rex, mine)).toBe("taken");
    expect(await there()).toEqual([theirs]);
    await hold?.release();
  });

  it("stays while whoever has the inbox may be at it, though another waits there since (second look)", async () => {
    const { rex, inbox, leave, there, mark } = await start();
    const [parked, mine] = [await leave("Parked."), await leave("Mine.")];
    // Started by a process that has gone, and waiting on the person since.
    const gone = await inbox.hold(rex);
    await mark(parked);
    await gone?.release();
    const hold = await inbox.hold(rex);
    expect(await inbox.takeBack(rex, mine)).toBe("unsure");
    expect(await there()).toEqual([parked, mine]);
    // The holder carries the other on: mine is nobody's.
    await mark(parked);
    expect(await inbox.takeBack(rex, mine)).toBe("taken");
    await hold?.release();
  });
});
