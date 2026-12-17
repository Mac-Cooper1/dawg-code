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

describe("the lead's closing turn", () => {
  const lead = (id: string, _round: number, closing: boolean) =>
    id === REX && !closing ? "@scout, look." : "Looked.";

  it.each([
    ["passes", { said: null, took: true }],
    ["is stopped or fails", { said: null, took: true }],
    ["is passed over, paused", { said: null, took: false }],
  ])("is owed once: when the lead %s at it, the rounds end there", (_how, at) => {
    let state = startRounds("Go.", group);
    const spoke: string[] = [];
    for (let guard = 0; guard < 20; guard += 1) {
      const { step, state: now } = nextStep(state, group, { rounds: 12, turns: 48 });
      state = now;
      if (step.kind !== "speak") {
        expect(step).toEqual({ kind: "done" });
        break;
      }
      spoke.push(`${group.handles.get(step.id)}${step.closing ? " (closing)" : ""}`);
      const said = step.closing ? at.said : lead(step.id, step.round, step.closing);
      state = afterTurn(state, group, step.id, said, step.closing ? at.took : true).state;
    }
    expect(spoke).toEqual(["rex", "scout", "rex (closing)"]);
  });

  it("is owed again when its own message brings teammates in, who answer", () => {
    const { spoke } = play(
      "Go.",
      (id, round) =>
        id !== REX
          ? "Looked."
          : round === 3
            ? "@biscuit, one more."
            : round === 1
              ? "@scout?"
              : "Done.",
      { limits: { rounds: 6, turns: 48 } },
    );
    expect(spoke).toEqual(["rex@1", "scout@2", "rex (closing)@3", "biscuit@4", "rex (closing)@5"]);
  });

  it("stays owed across a pause at the turns limit, and comes after Continue", () => {
    const limits = { rounds: 6, turns: 2 };
    const first = play("Go.", (id) => (id === REX ? "@scout?" : "Looked."), { limits });
    expect(first.spoke).toEqual(["rex@1", "scout@2"]);
    expect(first.end).toMatchObject({ kind: "pause", pause: { limit: "turns" } });
    const second = play("", () => "Together: done.", { limits, from: continued(first.state) });
    expect(second.spoke).toEqual(["rex (closing)@1"]);
    expect(second.end).toEqual({ kind: "done" });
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

  it("count only in what a message shows (review)", () => {
    const none = (text: string) => {
      const named = namedIn(text);
      return [...named.handles].length === 0 && !named.all && !named.you;
    };
    expect(none("Here is the log:\n\n    ERROR @scout failed\n\nThanks.")).toBe(true);
    expect(none("Log:\n\n\tat @scout\n\n    @you\n")).toBe(true);
    expect(none("All good. <!-- @scout @you -->")).toBe(true);
    expect(none("All good. <!-- @all, never closed")).toBe(true);
    expect(none('<span title="@scout">hi</span>')).toBe(true);
    expect(none("@sc\u200bout")).toBe(true);
    // What shows still counts: a line of prose indented, a link's text, a quote, a tag's text.
    expect([...namedIn("Ask:\n    @scout, please.").handles]).toEqual(["scout"]);
    expect([...namedIn("[@scout](https://example.com)").handles]).toEqual(["scout"]);
    expect(namedIn("> @you decide").you).toBe(true);
    expect([...namedIn("<b>@scout</b>").handles]).toEqual(["scout"]);
  });

  it("count nowhere a rendered message does not show as text (second look)", () => {
    const none = (text: string) => {
      const named = namedIn(text);
      return [...named.handles].length === 0 && !named.all && !named.you;
    };
    for (const text of [
      "Thanks, [all done](@you).",
      "Thanks, [all done](mailto:@scout).",
      "Thanks, [all done](<@scout>).",
      "Thanks, [all done](https://example.com/(x)/@scout).",
      'See [notes](https://example.com "@scout").',
      "See [notes](https://example.com '@all').",
      "See [notes](https://example.com (@scout)).",
      "All good.\n\n[r]: @you",
      'All good.\n\n[r]: https://example.com\n  "@scout"',
      "![chart](@scout)",
      "![@scout's chart](https://example.com/c.png)",
      "@scout\u0301 please",
      "@scout\u0430 please",
      "\u0430@scout",
    ]) {
      expect([text, none(text)]).toEqual([text, true]);
    }
    // A link's own text shows, and so does a name beside one.
    expect([...namedIn("[@scout](https://example.com) and @rex.").handles]).toEqual([
      "scout",
      "rex",
    ]);
    expect(namedIn("Over to [you](https://example.com), @you.").you).toBe(true);
    expect([...namedIn("@scout, é bien.").handles]).toEqual(["scout"]);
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
