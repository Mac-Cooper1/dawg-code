/**
 * Phase 6, milestone 10: background work never keeps a foreground agent from its seat. How seats
 * work without any is in ./units.test.ts.
 */
import { describe, expect, it } from "vitest";
import type { RequestPriority } from "../contracts/model.ts";
import { AgentSeats, type Seat } from "./seats.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function admit(
  seats: AgentSeats,
  owner: string,
  priority: RequestPriority,
  signal?: AbortSignal,
) {
  const agent = { seat: null as Seat | null, places: [] as number[], stopped: false };
  seats
    .admit({
      owner,
      priority,
      ...(signal === undefined ? {} : { signal }),
      onQueue: (place) => agent.places.push(place),
    })
    .then(
      (seat) => {
        agent.seat = seat;
      },
      () => {
        agent.stopped = true;
      },
    );
  await settle();
  return agent;
}

describe("a foreground agent", () => {
  it("is seated whatever background conversations and agents hold", async () => {
    const seats = new AgentSeats(2);
    seats.setActive("run-1", true, "background");
    const dawgs = await admit(seats, "run-1-agent", "background");
    expect([dawgs.seat !== null, seats.taken]).toEqual([true, 2]);
    seats.setActive("me", true);
    const mine = await admit(seats, "me-agent", "foreground");
    expect(mine.seat).not.toBeNull();
    // The person's own two fill the model: another of theirs waits, as it always did.
    const second = await admit(seats, "me-agent-2", "foreground");
    expect([second.seat, second.places]).toEqual([null, [1]]);
    // A background one that ends makes no room for it, since it was not in its way.
    dawgs.seat?.release();
    seats.setActive("run-1", false, "background");
    await settle();
    expect(second.seat).toBeNull();
    mine.seat?.release();
    await settle();
    expect(second.seat).not.toBeNull();
  });

  it("goes ahead of background agents in line, behind foreground ones", async () => {
    const seats = new AgentSeats(1);
    seats.setActive("me", true);
    const dawg = await admit(seats, "run-agent", "background");
    const first = await admit(seats, "me-agent", "foreground");
    const stop = new AbortController();
    const second = await admit(seats, "me-agent-2", "foreground", stop.signal);
    expect([dawg.places, first.places, second.places]).toEqual([[1, 2, 3], [1], [2]]);
    const giveBack = seats.lend("me");
    await settle();
    expect([first.seat !== null, second.seat, dawg.seat]).toEqual([true, null, null]);
    stop.abort();
    await settle();
    expect([second.stopped, dawg.places]).toEqual([true, [1, 2, 3, 2, 1]]);
    first.seat?.release();
    await settle();
    // Nobody's agent waits and the conversation lends its seat: the dawg's has it.
    expect(dawg.seat).not.toBeNull();
    giveBack();
  });
});

describe("a background agent", () => {
  it("waits for a seat nobody holds, and runs in its own conversation's place", async () => {
    const seats = new AgentSeats(1);
    seats.setActive("run", true, "background");
    const giveBack = seats.lend("run");
    seats.setActive("me", true);
    const agent = await admit(seats, "run-agent", "background");
    expect(agent.places).toEqual([1]);
    seats.setActive("me", false);
    await settle();
    expect(agent.seat).not.toBeNull();
    agent.seat?.release();
    agent.seat?.release();
    giveBack();
    expect(seats.taken).toBe(1);
    seats.setActive("run", false, "background");
    expect([seats.taken, seats.waiting]).toEqual([0, 0]);
  });
});
