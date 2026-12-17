/** Phase 6, milestone 4: the sentence at the top of All dawgs, every case of it. */
import type { DawgState } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { headline, subline } from "./headline.ts";

const NAMES = [
  ...["Rex", "Scout", "Biscuit", "Moose", "Juniper", "Pepper", "Hazel", "Tank", "Olive", "Banjo"],
  ...["Mabel", "Ziggy", "Domino", "Fern", "Gus", "Nacho", "Pickle", "Otis", "Waffles", "Clover"],
];

const team = (states: readonly DawgState[]) =>
  states.map((state, index) => ({ id: `d-${index}`, name: NAMES[index] ?? "", state }));
const say = (states: readonly DawgState[]) =>
  headline(team(states))
    .map(({ text }) => text)
    .join("");
const many = (count: number, state: DawgState): DawgState[] => Array(count).fill(state);

const CASES: readonly [what: string, states: DawgState[], text: string][] = [
  ["nobody", [], ""],
  ["one resting", ["resting"], "Rex is resting."],
  ["one paused", ["paused"], "Rex is paused."],
  ["one working", ["working"], "Rex is working."],
  ["one that needs the person", ["needs-you"], "Rex needs you."],
  ["one that failed", ["failed"], "Rex could not finish."],
  // Milestone 13: one with a report to read rests; the line under the headline says it has one.
  ["one with a report to read", ["finished"], "Rex is resting."],
  ["one that waits", ["waiting-for-model"], "Rex is waiting for the model."],
  ["everybody resting", many(5, "resting"), "Everyone is resting."],
  ["everybody paused", many(5, "paused"), "Everyone is paused."],
  // Paused ones are named or counted, never called resting.
  ["one paused, one resting", ["paused", "resting"], "Rex is paused. Scout is resting."],
  [
    "some paused, the rest resting",
    ["paused", "resting", "paused"],
    "Rex and Biscuit are paused. Scout is resting.",
  ],
  [
    "one paused, many resting",
    ["paused", ...many(4, "resting")],
    "Rex is paused. The others are resting.",
  ],
  [
    "many paused, one resting",
    [...many(5, "paused"), "resting"],
    "Rex, Scout and three more are paused. Pepper is resting.",
  ],
  [
    "many paused, many resting",
    [...many(4, "paused"), ...many(4, "resting")],
    "Rex, Scout and two more are paused. The others are resting.",
  ],
  // While others work, a paused one is not news: the mockup leaves it out.
  ["paused beside one at work", ["paused", "working"], "Scout is working."],
  ["paused beside one that needs you", ["needs-you", "paused"], "Rex needs you."],
  ["two at work", ["working", "working"], "Rex and Scout are working."],
  ["one of several at work", ["resting", "working", "paused"], "Scout is working."],
  ["three at work", many(3, "working"), "Rex, Scout and Biscuit are working."],
  ["everybody at work", many(5, "working"), "Everyone is working."],
  [
    "four at work and others resting",
    [...many(4, "working"), "resting"],
    // Nobody has been named before them, so not "four more".
    "Four are working.",
  ],
  [
    "the mockup's five",
    ["working", "needs-you", "working", "resting", "paused"],
    "Scout needs you. Rex and Biscuit are working.",
  ],
  [
    "one that failed among others",
    ["working", "failed", "resting"],
    "Scout could not finish. Rex is working.",
  ],
  [
    "everything at once",
    ["working", "needs-you", "failed", "finished", "waiting-for-model", "resting"],
    "Scout needs you. Biscuit could not finish. Rex is working. Juniper is waiting for the model.",
  ],
  [
    "three that need the person",
    [...many(3, "needs-you"), "resting"],
    "Rex, Scout and Biscuit need you.",
  ],
  [
    "five that need the person, of six",
    [...many(5, "needs-you"), "resting"],
    "Rex, Scout and three more need you.",
  ],
  ["everybody needing the person", many(6, "needs-you"), "Everyone needs you."],
  [
    "the mockup's twenty",
    [
      ...(["working", "needs-you", "working", "resting", "paused", "resting"] as const),
      ...(["working", "resting", "needs-you", "resting", "working"] as const),
      ...many(4, "resting"),
      "paused",
      ...many(4, "resting"),
    ],
    "Scout and Olive need you. Four more are working.",
  ],
  [
    "one at work, four waiting for the model",
    ["working", ...many(4, "waiting-for-model")],
    "Rex is working. Four more are waiting for the model.",
  ],
  ["twenty, all resting", many(20, "resting"), "Everyone is resting."],
  [
    "twenty, two of them paused",
    [...many(2, "paused"), ...many(18, "resting")],
    "Rex and Scout are paused. The others are resting.",
  ],
  ["twenty, fourteen at work", [...many(14, "working"), ...many(6, "resting")], "14 are working."],
];

describe("the headline", () => {
  it.each(CASES)("with %s", (_, states, text) => {
    expect(say(states)).toBe(text);
  });

  it("opens each dawg it names that wants something, and says how to draw the name", () => {
    const parts = headline(team(["working", "needs-you", "failed"]));
    expect(parts.filter(({ dawgId }) => dawgId !== undefined)).toEqual([
      { text: "Scout", dawgId: "d-1", tone: "need" },
      { text: "Biscuit", dawgId: "d-2", tone: "failed" },
    ]);
  });

  it("reads as one sentence after another, whatever the mix", () => {
    const states: DawgState[] = ["resting", "working", "needs-you", "paused", "finished", "failed"];
    for (let seed = 0; seed < 500; seed += 1) {
      const size = (seed % 20) + 1;
      const mixed = Array.from({ length: size }, (_, i) => states[(seed * (i + 3) + i * i) % 6]);
      const text = say(mixed as DawgState[]);
      expect(text).toMatch(/^[A-Z0-9][^.]*\.( [A-Z0-9][^.]*\.)*$/);
      expect(text).not.toMatch(/ {2}|undefined|\bno\b|one are/);
    }
  });
});

describe("the line under it (milestone 13)", () => {
  const under = (states: readonly DawgState[]) =>
    subline(team(states))
      .map(({ text }) => text)
      .join("");

  it("says who has a report to read, and nothing else", () => {
    expect(under(["working", "needs-you"])).toBe("");
    expect(under(["working", "finished"])).toBe("Scout has a report to read.");
    expect(under(["finished", "resting", "finished"])).toBe(
      "Rex and Biscuit have reports to read.",
    );
    // Each name opens its dawg.
    expect(subline(team(["finished"]))[0]).toEqual({ text: "Rex", dawgId: "d-0" });
  });
});
