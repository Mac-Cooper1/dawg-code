/** What every client says of code in a dawg's own folder (Phase 6, milestone 20). */
import { describe, expect, it } from "vitest";
import type { CompatItem } from "./common.ts";
import { dawgFolderNotes, dawgFolderText, neverForADawg } from "./dawg-folder-code.ts";

const item = (kind: CompatItem["kind"], note = "Runs a command from the project's files.") => ({
  kind,
  notes: [note],
  source: { path: "/d/home/.claude/settings.json", origin: "claude", scope: "project" } as const,
});
const REX = "Rex’s folder";

describe("code in a dawg's folder", () => {
  it("is named by what a dawg uses of it, and by its folder", () => {
    const items = [item("skill"), item("hook"), item("mcp-server"), item("agent")];
    expect(dawgFolderText(REX, items, true)).toMatch(
      /^The hooks, skills and subagents in Rex’s folder run in the same sandbox as its commands\./,
    );
    expect(dawgFolderText(REX, [item("hook")], false)).toBe(
      "These hooks may run. Dawg Code asks again if any of them changes.",
    );
    expect(dawgFolderText(REX, [], true)).toBe("Nothing in Rex’s folder needs your consent.");
  });

  it("says what a dawg never uses, whatever is approved", () => {
    expect(neverForADawg(item("mcp-server"))).toBe(true);
    expect(neverForADawg(item("other"))).toBe(true);
    expect(neverForADawg(item("command"))).toBe(false);
    expect(dawgFolderNotes(REX, item("other", "Runs vite."))).toEqual([
      "A dawg never uses this from its own folder, so approving it changes nothing.",
    ]);
    expect(dawgFolderText(REX, [item("mcp-server"), item("other")], true)).toMatch(
      /^Nothing listed here runs for a dawg\./,
    );
  });

  it("never calls it a project", () => {
    expect(dawgFolderNotes(REX, item("hook"))).toEqual([
      "Runs a command from the files in Rex’s folder.",
    ]);
    const code = "Project code: its hooks take effect only once you approve the project's code.";
    expect(dawgFolderNotes(REX, item("agent", code))).toEqual([
      "Its hooks take effect only once you approve the code in Rex’s folder.",
    ]);
  });
});
