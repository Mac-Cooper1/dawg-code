/**
 * Phase 6, milestone 1: the words about dawgs, and the starting roles. A dawg is a dawg or is
 * called by its name, never a bot or an agent, in anything a person can read; `dawg dawgs` prints
 * only what is here, and its own test checks that too (packages/cli/src/dawgs.test.ts).
 */
import { readFile } from "node:fs/promises";
import { checkDawgLine, DAWG_LIMITS } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { CODE_TOOLS, CORE_TOOLS, SCHEDULING_TOOLS, WEB_TOOLS } from "../tools/index.ts";
import { STARTING_ROLES } from "./words.ts";

/** "bot" and "agent" in any case, plural or joined to another word; not "both" or "bottom". */
const FORBIDDEN = /agent|bot(?!h\b|tom|tle|her)/i;

describe("the words", () => {
  it("say neither bot nor agent, anywhere in their file", async () => {
    for (const word of ["Agent", "subagents", "bots", "ChatBot", "dawgbot", "AGENTS", "bot's"]) {
      expect(word).toMatch(FORBIDDEN);
    }
    expect("both, at the bottom, bother").not.toMatch(FORBIDDEN);
    const source = await readFile(new URL("./words.ts", import.meta.url), "utf8");
    expect(source.length).toBeGreaterThan(5000);
    expect(source.match(FORBIDDEN)).toBeNull();
  });

  it("are calm: no exclamation marks", async () => {
    const source = await readFile(new URL("./words.ts", import.meta.url), "utf8");
    // The language's own "!=" and "!value" apart, and "<!--" never.
    expect(source.match(/[a-z]!/i)).toBeNull();
  });
});

describe("the starting roles", () => {
  it("are the six of the plan", () => {
    expect(STARTING_ROLES.map(({ id, role }) => [id, role])).toEqual([
      ["lead", "Lead"],
      ["researcher", "Researcher"],
      ["writer", "Writer"],
      ["reviewer", "Reviewer"],
      ["planner", "Planner"],
      ["builder", "Builder"],
    ]);
  });

  it.each(STARTING_ROLES)("$role can be a dawg's as it stands", (role) => {
    expect(checkDawgLine(role.role, DAWG_LIMITS.roleCharacters)).toEqual({
      ok: true,
      line: role.role,
    });
    expect(checkDawgLine(role.description, DAWG_LIMITS.descriptionCharacters)).toEqual({
      ok: true,
      line: role.description,
    });
    const words = role.instructions.split(/\s+/).filter((word) => word !== "");
    expect(words.length).toBeGreaterThanOrEqual(80);
    expect(words.length).toBeLessThanOrEqual(160);
    // To the dawg, not about it, and nothing it cannot do yet.
    expect(role.instructions).toMatch(/^You /);
    expect(role.instructions).not.toMatch(
      /\bhand(s|ed)? off|handoff|schedule|job runs|group chat/i,
    );
  });

  it("have every tool, or a list of tools there are, with those its memory needs", () => {
    const known = [...CORE_TOOLS, ...WEB_TOOLS, ...SCHEDULING_TOOLS, ...CODE_TOOLS].map(
      (tool) => tool.name,
    );
    const lists = Object.fromEntries(STARTING_ROLES.map(({ id, tools }) => [id, tools]));
    expect(lists.lead).toBe("all");
    expect(lists.builder).toBe("all");
    const files = ["Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"];
    expect(lists.researcher).toEqual(files);
    expect(lists.writer).toEqual(files);
    expect(lists.planner).toEqual(files);
    expect(lists.reviewer).toEqual([...files, "Bash"]);
    for (const name of lists.reviewer ?? []) expect(known).toContain(name);
  });
});
