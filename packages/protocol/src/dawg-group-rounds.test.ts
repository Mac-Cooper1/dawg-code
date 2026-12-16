/**
 * Phase 6, milestone 7: who speaks in a group chat, and each of its limits, as data.
 */
import { describe, expect, it } from "vitest";
import {
  afterTurn,
  continued,
  inOrder,
  isPass,
  namedIn,
  nextStep,
  type RoundsGroup,
  type RoundsState,
  type Step,
  startRounds,
} from "./dawg-group-rounds.ts";
import type { DawgGroupLimits } from "./dawg-groups.ts";

const REX = "d-rex00001";
const SCOUT = "d-scout001";
const BISCUIT = "d-biscuit1";

const group: RoundsGroup = {
  members: [SCOUT, REX, BISCUIT],
  lead: REX,
  answers: "lead",
  handles: new Map([
    [REX, "rex"],
    [SCOUT, "scout"],
    [BISCUIT, "biscuit"],
  ]),
};
const LIMITS: DawgGroupLimits = { rounds: 3, turns: 8 };

/** Plays the rounds out: each speaker says what `say` gives it (null for a pass). */
function play(
  message: string,
  say: (id: string, round: number, closing: boolean) => string | null,
  options: { group?: RoundsGroup; limits?: DawgGroupLimits; from?: RoundsState } = {},
): { spoke: string[]; end: Step; state: RoundsState; you: boolean } {
  const g = options.group ?? group;
  let state = options.from ?? startRounds(message, g);
  const spoke: string[] = [];
  for (let guard = 0; guard < 100; guard += 1) {
    const { step, state: now } = nextStep(state, g, options.limits ?? LIMITS);
    state = now;
    if (step.kind !== "speak") return { spoke, end: step, state, you: false };
    const said = say(step.id, step.round, step.closing);
    spoke.push(`${g.handles.get(step.id)}${step.closing ? " (closing)" : ""}@${step.round}`);
    const after = afterTurn(state, g, step.id, said, true);
    state = after.state;
    if (after.you) return { spoke, end: { kind: "done" }, state, you: true };
  }
  throw new Error("The rounds never ended.");
}

describe("who speaks", () => {
  it("gives a message with no name to the lead, and stops when nobody is named", () => {
    const { spoke, end } = play("How is the release?", () => "Fine.");
    expect(spoke).toEqual(["rex@1"]);
    expect(end).toEqual({ kind: "done" });
  });

  it("brings a teammate in at the next round, and the lead closes", () => {
    const { spoke, end } = play("How is the release?", (id, _round, closing) =>
      id !== REX ? "The notes are fine." : closing ? "All good." : "@scout, check the notes.",
    );
    expect(spoke).toEqual(["rex@1", "scout@2", "rex (closing)@3"]);
    expect(end).toEqual({ kind: "done" });
  });

  it("gives a named member the message, lead first, then the members' order", () => {
    expect(play("@biscuit and @Scout, and @rex too", () => "ok").spoke).toEqual([
      "rex@1",
      "scout@1",
      "biscuit@1",
      "rex (closing)@2",
    ]);
    expect(play("@all", () => "ok").spoke.slice(0, 3)).toEqual(["rex@1", "scout@1", "biscuit@1"]);
    expect(play("@scout only", () => "ok").spoke).toEqual(["scout@1"]);
  });

  it("gives a message with no name to everyone when the group chat says so", () => {
    const everyone = { ...group, answers: "everyone" as const };
    expect(play("Status?", () => "ok", { group: everyone }).spoke).toEqual([
      "rex@1",
      "scout@1",
      "biscuit@1",
      "rex (closing)@2",
    ]);
  });

  it("keeps a member nobody named silent after the first round", () => {
    const { spoke } = play("@all", (id, round) =>
      id === SCOUT && round === 1 ? "@biscuit?" : "ok",
    );
    expect(spoke).toEqual(["rex@1", "scout@1", "biscuit@1", "biscuit@2", "rex (closing)@3"]);
  });

  it("lets a pass add nothing: no closing for it, and no names in it", () => {
    const { spoke } = play("Status?", (id) => (id === REX ? "@scout?" : null));
    expect(spoke).toEqual(["rex@1", "scout@2"]);
    expect(play("@scout", () => null).spoke).toEqual(["scout@1"]);
  });

  it("ends the rounds when a member names the person", () => {
    const { spoke, you } = play("Ship it?", (id) =>
      id === REX ? "@scout, look." : "@you decide.",
    );
    expect(spoke).toEqual(["rex@1", "scout@2"]);
    expect(you).toBe(true);
  });

  it("never brings in a member that is not one, nor the speaker itself", () => {
    expect(play("@moose and @rex", () => "ok").spoke).toEqual(["rex@1"]);
    const { spoke } = play("Hi", (id, round) => (id === REX && round === 1 ? "@rex @all" : "ok"));
    expect(spoke).toEqual(["rex@1", "scout@2", "biscuit@2", "rex (closing)@3"]);
  });
});

describe("the limits", () => {
  const ping = (id: string) => (id === SCOUT ? "@biscuit" : "@scout");

  it("pause the rounds at the rounds limit, and Continue goes on under the same limits", () => {
    const first = play("@scout", ping);
    expect(first.spoke).toEqual(["scout@1", "biscuit@2", "scout@3"]);
    expect(first.end).toEqual({ kind: "pause", pause: { limit: "rounds", count: 3 } });
    const second = play("", ping, { from: continued(first.state) });
    expect(second.spoke).toEqual(["biscuit@1", "scout@2", "biscuit@3"]);
    expect(second.end).toEqual({ kind: "pause", pause: { limit: "rounds", count: 3 } });
  });

  it("pause at the turns limit, in the middle of a round, and the round goes on after it", () => {
    const limits = { rounds: 3, turns: 2 };
    const first = play("@all", () => "ok", { limits });
    expect(first.spoke).toEqual(["rex@1", "scout@1"]);
    expect(first.end).toEqual({ kind: "pause", pause: { limit: "turns", count: 2 } });
    const second = play("", () => "ok", { limits, from: continued(first.state) });
    expect(second.spoke).toEqual(["biscuit@1", "rex (closing)@2"]);
    expect(second.end).toEqual({ kind: "done" });
  });

  it("count a pass as a turn, and a member passed over as none", () => {
    let state = startRounds("@all", group);
    state = nextStep(state, group, LIMITS).state;
    state = afterTurn(state, group, REX, null, true).state;
    state = afterTurn(state, group, SCOUT, null, false).state;
    expect(state.turns).toBe(1);
  });

  it("pass over a member the person removed meanwhile", () => {
    const state = startRounds("@all", group);
    const fewer = { ...group, members: [REX, BISCUIT] };
    const { spoke } = play("", () => "ok", { group: fewer, from: state });
    expect(spoke).toEqual(["rex@1", "biscuit@1", "rex (closing)@2"]);
  });
});

describe("names", () => {
  it("count outside code only", () => {
    const text = [
      "Ask @Scout.",
      "`@biscuit` is a handle,",
      "```",
      "@rex in a block",
      "```",
      "and ~~~ fences ~~~ too. Mail me@rex.dev, see @rex.dev or a/@rex.",
    ].join("\n");
    expect([...namedIn(text).handles]).toEqual(["scout"]);
    expect(namedIn("```\n@all\n").all).toBe(false);
    expect(namedIn("Over to @you.").you).toBe(true);
    expect(namedIn("(@all)").all).toBe(true);
  });

  it("tell a pass from a message", () => {
    for (const text of ["pass", " Pass. ", "*pass*", "PASS", "`pass`"])
      expect(isPass(text)).toBe(true);
    for (const text of ["I pass", "pass, but", "passing", "", "bypass"])
      expect(isPass(text)).toBe(false);
  });

  it("order members lead first, then as listed", () => {
    expect(inOrder([BISCUIT, REX, SCOUT, "d-nobody1"], group)).toEqual([REX, SCOUT, BISCUIT]);
    expect(inOrder([BISCUIT], { ...group, lead: null })).toEqual([BISCUIT]);
  });
});
