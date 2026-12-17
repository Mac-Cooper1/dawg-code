/**
 * Phase 6, milestone 1: the rules of a dawg's line and handle that every client shares, and how
 * the roster's events are told from a session's.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { eventSamples } from "./__fixtures__/samples.ts";
import {
  checkDawgLine,
  countCharacters,
  DAWG_LIMITS,
  DawgModeSchema,
  dawgHandleFromName,
  dawgHandleProblem,
  writtenDawgHandle,
} from "./dawgs.ts";
import {
  type EngineEvent,
  EVENT_NAMES,
  isRosterEventName,
  isSessionEvent,
  parseEvent,
  ReplayedEventsSchema,
  ROSTER_EVENT_NAMES,
  type RosterEventName,
  type SessionEvent,
} from "./events.ts";
import { methods } from "./methods.ts";

const NONE: ReadonlySet<string> = new Set();

const SELECTOR = String.fromCodePoint(0xfe0f);
const JOINER = String.fromCodePoint(0x200d);
/** As the macOS picker inserts them. */
const EMOJI = {
  tools: `\u{1f6e0}${SELECTOR}`,
  heart: `\u2764${SELECTOR}`,
  serviceDog: `\u{1f415}${JOINER}\u{1f9ba}`,
  technologist: `\u{1f469}${JOINER}\u{1f4bb}`,
};

describe("checkDawgLine", () => {
  it("trims, and refuses a line with nothing in it", () => {
    expect(checkDawgLine("  Rex \n", 64)).toEqual({ ok: true, line: "Rex" });
    expect(checkDawgLine(" \t\n", 64)).toEqual({ ok: false, problem: { kind: "empty" } });
  });

  it("counts characters as a person does", () => {
    // Four code units each, and one character to a person.
    const flag = "\u{1F1EB}\u{1F1F7}";
    expect(countCharacters(flag.repeat(48))).toBe(48);
    expect(checkDawgLine(flag.repeat(48), 48)).toEqual({ ok: true, line: flag.repeat(48) });
    expect(checkDawgLine(flag.repeat(49), 48)).toEqual({
      ok: false,
      problem: { kind: "too-long", characters: 49, max: 48 },
    });
    // An accent written as a character of its own adds nothing to the count.
    expect(checkDawgLine("e\u0301".repeat(48), 48).ok).toBe(true);
    expect(checkDawgLine("e".repeat(49), 48).ok).toBe(false);
  });

  it("refuses what visibleText writes out, and a line break, and says where", () => {
    expect(checkDawgLine("Re\u200bx", 64)).toEqual({
      ok: false,
      problem: { kind: "hidden", character: "\u200b", before: "Re" },
    });
    for (const character of [
      "\u202e",
      "\u2066",
      "\u00ad",
      "\ufeff",
      "\u001b",
      "\n",
      "\t",
      "\ud800",
    ])
      expect(checkDawgLine(`Re${character}x`, 64)).toEqual({
        ok: false,
        problem: { kind: "hidden", character, before: "Re" },
      });
  });

  it("takes an emoji whole, with the selector or the joiner that belongs to it", () => {
    for (const emoji of Object.values(EMOJI)) {
      expect(checkDawgLine(`Rex ${emoji}`, 64)).toEqual({ ok: true, line: `Rex ${emoji}` });
      expect(checkDawgLine(`${emoji}${emoji}`, 2)).toEqual({ ok: true, line: emoji + emoji });
      // One character each, however many it is made of.
      expect(checkDawgLine(emoji.repeat(48), 48).ok).toBe(true);
      expect(checkDawgLine(emoji.repeat(49), 48)).toEqual({
        ok: false,
        problem: { kind: "too-long", characters: 49, max: 48 },
      });
    }
  });

  it("refuses the same selectors and joiners anywhere else", () => {
    const refusedAt = (line: string, before: string, character: string) =>
      expect(checkDawgLine(line, 64)).toEqual({
        ok: false,
        problem: { kind: "hidden", character, before },
      });
    for (const hidden of [SELECTOR, JOINER]) {
      refusedAt(`Rex${hidden}`, "Rex", hidden);
      refusedAt(`R${hidden}ex`, "R", hidden);
      refusedAt(`${hidden}Rex`, "", hidden);
      // One more than the emoji has, and one that joins or styles what is no emoji of the set.
      for (const emoji of Object.values(EMOJI)) {
        refusedAt(`${emoji}${hidden}`, emoji, hidden);
        refusedAt(`${emoji}${hidden}Rex`, emoji, hidden);
      }
    }
    const [dog = ""] = EMOJI.serviceDog;
    refusedAt(`${dog}${JOINER}${JOINER}${dog}`, dog, JOINER);
    refusedAt(`${dog}${JOINER}${dog}`, dog, JOINER);
    // A right-to-left mark or a zero-width space between two emoji.
    for (const code of [0x202e, 0x200b]) {
      const character = String.fromCodePoint(code);
      refusedAt(`${EMOJI.heart}${character}${EMOJI.heart}`, EMOJI.heart, character);
    }
  });

  it("refuses one character made of endless parts (review)", () => {
    const jamo = String.fromCodePoint(0x1100);
    const virama = String.fromCodePoint(0x915, 0x94d);
    for (const line of [jamo.repeat(2000), `${virama.repeat(1000)}a`, `Rex ${jamo.repeat(17)}`]) {
      const checked = checkDawgLine(line, 64);
      expect(checked.ok, line.slice(0, 10)).toBe(false);
      if (!checked.ok) expect(checked.problem.kind).toBe("dense");
    }
    expect(checkDawgLine(`Rex ${jamo.repeat(17)}`, 64)).toEqual({
      ok: false,
      problem: { kind: "dense", before: "Rex " },
    });
    // What a script or an emoji needs fits: a Hangul syllable written out, a family of four.
    const family = [0x1f469, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466];
    const fits = `${String.fromCodePoint(0x1112, 0x1161, 0x11ab)} ${String.fromCodePoint(...family)}`;
    expect(checkDawgLine(fits, 64)).toEqual({ ok: true, line: fits });
  });

  it("refuses a line in which nothing shows (review)", () => {
    const blank = String.fromCodePoint(0x2800);
    for (const line of [blank, `${blank} ${blank}`, "\u3000\u2003", "\u0301\u0301"]) {
      expect(checkDawgLine(line, 64), JSON.stringify(line)).toEqual({
        ok: false,
        problem: { kind: "empty" },
      });
    }
    expect(checkDawgLine(`Rex${blank}x`, 64).ok).toBe(true);
  });

  it("refuses a pile of marks on one letter, and text too long to count", () => {
    expect(checkDawgLine(`Re\u0301x${"\u0301".repeat(40)}`, 64)).toEqual({
      ok: false,
      problem: { kind: "marks", before: "Re\u0301x" },
    });
    expect(checkDawgLine("a".repeat(1_000_000), 64)).toEqual({
      ok: false,
      problem: { kind: "too-long", characters: 1_000_000, max: 64 },
    });
  });
});

describe("handles", () => {
  it("takes one as a person writes it", () => {
    expect(writtenDawgHandle(" @Rex-2 ")).toBe("rex-2");
    expect(dawgHandleProblem("rex-2")).toBeNull();
    expect(dawgHandleProblem("a")).toBeNull();
    expect(dawgHandleProblem("a".repeat(32))).toBeNull();
    for (const bad of ["", "-rex", "rex-", "Rex", "re x", "réx", "rex\n", "@rex", "../rex"])
      expect(dawgHandleProblem(bad)).toBe("form");
    expect(dawgHandleProblem("a".repeat(33))).toBe("form");
    expect(dawgHandleProblem("all")).toBe("reserved");
    expect(dawgHandleProblem("you")).toBe("reserved");
    // Review: nor one shaped like an id, which `@` would make another dawg's.
    expect(dawgHandleProblem("d-7k2m9x4q")).toBe("reserved");
    expect(dawgHandleProblem("d-7k2m9x4")).toBeNull();
    expect(dawgHandleFromName("D-7K2M9X4Q", NONE)).toBe("d-7k2m9x4q-2");
  });

  it("makes one from a name", () => {
    expect(dawgHandleFromName("Rex", NONE)).toBe("rex");
    expect(dawgHandleFromName("Renée O’Hara, the 2nd!", NONE)).toBe("renee-o-hara-the-2nd");
    expect(dawgHandleFromName("日本語", NONE)).toBe("dawg");
    // Cut to fit, and never ending in a hyphen.
    expect(dawgHandleFromName(`${"a".repeat(31)} b`, NONE)).toBe("a".repeat(31));
    expect(dawgHandleFromName("All", NONE)).toBe("all-2");
    expect(dawgHandleFromName("You", new Set(["you-2"]))).toBe("you-3");
  });

  it("makes one from what is beside the emoji", () => {
    expect(dawgHandleFromName(`Rex ${EMOJI.serviceDog}`, NONE)).toBe("rex");
    expect(dawgHandleFromName(`${EMOJI.tools}Rex${EMOJI.heart}Max`, NONE)).toBe("rex-max");
    expect(dawgHandleFromName(EMOJI.technologist, NONE)).toBe("dawg");
    // The key "1" and the sign "TM" are emoji here, not a digit and two letters.
    expect(dawgHandleFromName(`Rex 1${SELECTOR}\u20e3 \u2122${SELECTOR}`, NONE)).toBe("rex");
  });

  it("numbers one that is taken, still within the limit", () => {
    const long = "a".repeat(32);
    expect(dawgHandleFromName("Rex", new Set(["rex", "rex-2"]))).toBe("rex-3");
    expect(dawgHandleFromName(long, new Set([long]))).toBe(`${"a".repeat(30)}-2`);
    const taken = new Set<string>();
    for (let i = 0; i < DAWG_LIMITS.dawgs * 2; i += 1) {
      const handle = dawgHandleFromName("★", taken);
      expect(dawgHandleProblem(handle)).toBeNull();
      taken.add(handle);
    }
    expect(taken.size).toBe(DAWG_LIMITS.dawgs * 2);
  });
});

describe("the protocol", () => {
  it("has no way to say bypassPermissions", () => {
    expect(DawgModeSchema.options).not.toContain("bypassPermissions");
    const { dawg } = eventSamples["dawg.updated"].payload;
    expect(parseEvent("dawg.updated", eventSamples["dawg.updated"].payload).ok).toBe(true);
    expect(
      parseEvent("dawg.updated", {
        ...eventSamples["dawg.updated"].payload,
        dawg: { ...dawg, mode: "bypassPermissions" },
      }).ok,
    ).toBe(false);
  });

  it("takes only ids it made, so one can never step out of the dawgs folder", () => {
    for (const method of ["dawg.get", "dawg.delete"] as const) {
      for (const dawgId of ["", ".", "..", "d-../../xx", "d-ABCDEFGH", "d-abcdefgh/x", "groups"]) {
        expect(methods[method].params.safeParse({ dawgId }).success).toBe(false);
      }
      expect(methods[method].params.safeParse({ dawgId: "d-abcdefgh" }).success).toBe(true);
    }
  });
});

describe("roster events", () => {
  it("are told from a session's by their payloads, for every event there is", () => {
    for (const name of EVENT_NAMES) {
      const parsed = parseEvent(name, eventSamples[name].payload);
      if (!parsed.ok) throw new Error(`${name}'s sample does not parse`);
      expect(isSessionEvent(parsed.event)).toBe("sessionId" in parsed.event.payload);
      expect(isRosterEventName(name)).toBe(!("sessionId" in parsed.event.payload));
    }
    expect(ROSTER_EVENT_NAMES).toEqual([
      "dawg.updated",
      "dawg.removed",
      "dawg.memoryChanged",
      // Milestone 7: the group chats'.
      "dawg.group.updated",
      "dawg.group.removed",
      // Milestone 12: a dawg's runs.
      "dawg.run.updated",
      // Milestone 15: a dawg's jobs.
      "dawg.jobsChanged",
    ]);
    expectTypeOf<RosterEventName>().toEqualTypeOf<
      | "dawg.updated"
      | "dawg.removed"
      | "dawg.memoryChanged"
      | "dawg.group.updated"
      | "dawg.group.removed"
      | "dawg.run.updated"
      | "dawg.jobsChanged"
    >();
  });

  it("must be ruled out before a sessionId is read", () => {
    expectTypeOf<SessionEvent["payload"]["sessionId"]>().toEqualTypeOf<string>();
    // @ts-expect-error A roster event has none.
    type _Any = EngineEvent["payload"]["sessionId"];
  });

  it("are dropped from a session's replay, where they cannot be", () => {
    const events = ReplayedEventsSchema.parse([
      { event: "dawg.removed", payload: eventSamples["dawg.removed"].payload },
      { event: "dawg.updated", payload: { nonsense: true } },
      { event: "message.delta", payload: eventSamples["message.delta"].payload },
    ]);
    expect(events.map((event) => event.event)).toEqual(["message.delta"]);
  });
});
