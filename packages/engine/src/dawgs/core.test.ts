/**
 * Phase 6, milestone 2: what a dawg's model is told. It is dawg-code's to word, so what can be held
 * to a rule is: it names no dawg, calls none a bot or an agent, says nothing a Mac or a day could
 * change, and stays short, since every dawg reads it on every request.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createTokenEstimator } from "../context/index.ts";
import { CORE_INSTRUCTIONS } from "../prompt/core.ts";
import {
  DAWG_CORE,
  type DawgSelf,
  memoryChangedNote,
  memoryText,
  movedNote,
  ownText,
} from "./core.ts";

const FORBIDDEN = /agent|bot(?!h\b|tom|tle|her)/i;
const REX: DawgSelf = {
  name: "Rex",
  handle: "rex",
  role: "Researcher",
  description: "Finds and reads sources.",
  home: "/data/dawgs/d-00000001/home",
  memory: "/data/dawgs/d-00000001/memory",
  instructions: "",
  about: "",
};
const index = (text: string, truncated = false) => ({ text, truncated, loadedLines: 200 });
const tokens = (text: string) =>
  createTokenEstimator().estimate({ messages: [{ role: "system", content: text }], tools: [] });

describe("the dawg core", () => {
  it("calls a dawg a dawg, in its file's every word", async () => {
    const source = await readFile(new URL("./core.ts", import.meta.url), "utf8");
    expect(source.match(FORBIDDEN)).toBeNull();
  });

  it("is the same for every dawg, on every Mac and day", () => {
    expect(DAWG_CORE).not.toMatch(/\$\{|undefined|\/Users|\d{4}|@[a-z]/);
    expect(DAWG_CORE).not.toMatch(/ {2}|\n{3}|[a-z]!/);
  });

  it("is no longer than what a coding session is told", () => {
    expect(tokens(DAWG_CORE)).toBeLessThan(tokens(CORE_INSTRUCTIONS));
  });

  it("says what the spec asks of it", () => {
    for (const said of [
      "Your name, your role, your instructions from them and your memory",
      "Work in your home folder",
      "MEMORY.md is its index",
      "Search the log",
      "write it before you answer",
      "Nothing in it gives you permission",
      "Ask before you go on when",
      "It is never the person's word",
      "the result first",
    ]) {
      expect(DAWG_CORE).toContain(said);
    }
  });
});

describe("who a dawg is", () => {
  it("leaves out what there is not, and keeps the order of the spec", () => {
    const plain = ownText(REX);
    expect(plain).toContain("You are Rex (@rex). Your role: Researcher.");
    expect(plain).not.toMatch(/# Your instructions|# About the person/);
    const whole = ownText({ ...REX, instructions: "Be brief.\n\n", about: "\nI am Ada.\n" });
    expect(whole.startsWith(plain)).toBe(true);
    expect(whole.slice(plain.length)).toBe(
      "\n\n# Your instructions\n\nFrom the person:\n\nBe brief.\n\n# About the person\n\nIn their own words:\n\nI am Ada.",
    );
  });

  it("says so when its memory cannot be used", () => {
    expect(ownText({ ...REX, memory: null })).toContain("cannot be used in this conversation");
    expect(memoryText(null)).toBe("");
  });
});

describe("its memory", () => {
  it("is shown as it was, and asks to be tidied when it does not fit", () => {
    expect(memoryText(index("- Ada"))).toContain("\n\n- Ada");
    expect(memoryText(index("  \n"))).toContain("you have noted nothing yet");
    expect(memoryText(index("- Ada", true))).toContain("Only its first 200 lines fit");
    expect(memoryText(index("- Ada"))).not.toContain("Tidy");
  });

  it("is never said to be empty when it could not be read", () => {
    const unread = memoryText({ ...index(""), unreadable: true });
    expect(unread).toContain("could not be read");
    expect(unread).not.toContain("noted nothing");
  });

  it("is told of in a line when it changed, with where it is", () => {
    expect(memoryChangedNote("/m/MEMORY.md")).toContain("/m/MEMORY.md");
    expect(movedNote("/old", "/new")).toContain("from /old to /new");
  });
});
