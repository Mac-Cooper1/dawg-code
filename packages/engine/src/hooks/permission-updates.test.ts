/**
 * A PermissionRequest hook's rule changes (hooks reference, "Permission update entries"):
 * `addRules`, `replaceRules` and `removeRules`, each reaching only the level its destination
 * names, and the overlay that keeps them over a reload.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PermissionRule, SettingsFileRef } from "@dawg/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { PermissionState } from "../contracts/permissions.ts";
import { RuleOverlay, ruleEditOf, ruleKey, saveLocalEdit } from "./permission-updates.ts";

type Rules = PermissionState["rules"];

const from = (
  source: SettingsFileRef["source"],
  origin: SettingsFileRef["origin"] = "dawg",
): SettingsFileRef => ({ source, origin, path: origin === null ? null : `/x/${source}.json` });
const rule = (text: string, ref: SettingsFileRef): PermissionRule => ({ rule: text, from: ref });
const names = (list: readonly PermissionRule[]) => list.map((r) => r.rule);

/** One rule at every level, dawg's and Claude Code's, and one from the command line. */
function rules(): Rules {
  return {
    allow: [
      rule("Bash(touch flags)", from("flags", null)),
      rule("Bash(touch local)", from("local")),
      rule("Bash(touch local-claude)", from("local", "claude")),
      rule("Bash(touch project)", from("project")),
      rule("Bash(touch project-claude)", from("project", "claude")),
      rule("Bash(touch user)", from("user")),
      rule("Bash(touch user-claude)", from("user", "claude")),
    ],
    ask: [],
    deny: [rule("Read(.env)", from("user", "claude"))],
  };
}

describe("reading entries", () => {
  it("maps each type, behavior and destination; rules become Tool(content)", () => {
    expect(
      ruleEditOf({
        type: "replaceRules",
        behavior: "deny",
        destination: "projectSettings",
        rules: [{ toolName: "Bash", ruleContent: "rm *" }, { toolName: "WebFetch" }, { x: 1 }],
      }),
    ).toEqual({
      op: "replace",
      list: "deny",
      level: "project",
      rules: ["Bash(rm *)", "WebFetch"],
      claudeOnly: false,
    });
    expect(
      ruleEditOf({
        type: "removeRules",
        behavior: "allow",
        destination: "userSettings",
        rules: [{ toolName: "Bash" }, { toolName: "Bash" }],
      }),
    ).toMatchObject({ op: "remove", level: "user", rules: ["Bash"] });
    // replaceRules may name nothing: it clears the level.
    expect(
      ruleEditOf({ type: "replaceRules", behavior: "ask", destination: "session", rules: [] }),
    ).toMatchObject({ op: "replace", rules: [] });
    // Others need a rule; unknown kinds and destinations are not rule edits.
    expect(
      ruleEditOf({ type: "removeRules", behavior: "allow", destination: "session", rules: [] }),
    ).toBeNull();
    expect(
      ruleEditOf({
        type: "addRules",
        behavior: "allow",
        destination: "policySettings",
        rules: [{ toolName: "Bash" }],
      }),
    ).toBeNull();
    expect(ruleEditOf({ type: "setMode", mode: "plan", destination: "session" })).toBeNull();
  });

  it("treats Tool, Tool() and Tool(*) as one rule", () => {
    expect(ruleKey("Bash")).toBe("Bash");
    expect(ruleKey("Bash()")).toBe("Bash");
    expect(ruleKey("Bash(*)")).toBe("Bash");
    expect(ruleKey("Bash(npm *)")).toBe("Bash(npm *)");
  });
});

describe("the levels each destination reaches", () => {
  const edit = (entry: Record<string, unknown>) => {
    const out = ruleEditOf(entry);
    if (out === null) throw new Error("not an edit");
    return out;
  };

  it("removeRules reaches its own level only, and never the command line's", () => {
    const overlay = new RuleOverlay();
    const all = [
      "Bash(touch flags)",
      "Bash(touch local)",
      "Bash(touch local-claude)",
      "Bash(touch project)",
      "Bash(touch project-claude)",
      "Bash(touch user)",
      "Bash(touch user-claude)",
    ].map((r) => {
      const [, content] = /\((.*)\)/.exec(r) ?? [];
      return { toolName: "Bash", ruleContent: content };
    });
    for (const [destination, kept] of [
      ["userSettings", ["flags", "local", "local-claude", "project", "project-claude"]],
      ["projectSettings", ["flags", "local", "local-claude", "user", "user-claude"]],
      ["localSettings", ["flags", "project", "project-claude", "user", "user-claude"]],
      [
        "session",
        ["flags", "local", "local-claude", "project", "project-claude", "user", "user-claude"],
      ],
    ] as const) {
      const out = overlay.apply(
        rules(),
        edit({ type: "removeRules", behavior: "allow", destination, rules: all }),
      );
      expect(names(out.allow)).toEqual(kept.map((k) => `Bash(touch ${k})`));
      // The other lists are untouched.
      expect(names(out.deny)).toEqual(["Read(.env)"]);
    }
  });

  it("replaceRules clears its level of that list and puts its rules first", () => {
    const overlay = new RuleOverlay();
    const out = overlay.apply(
      rules(),
      edit({
        type: "replaceRules",
        behavior: "allow",
        destination: "projectSettings",
        rules: [{ toolName: "Bash", ruleContent: "npm test" }],
      }),
    );
    expect(names(out.allow)).toEqual([
      "Bash(npm test)",
      "Bash(touch flags)",
      "Bash(touch local)",
      "Bash(touch local-claude)",
      "Bash(touch user)",
      "Bash(touch user-claude)",
    ]);
    // The rule it holds belongs to the project level: a later removal there reaches it.
    const removed = overlay.apply(
      out,
      edit({
        type: "removeRules",
        behavior: "allow",
        destination: "projectSettings",
        rules: [{ toolName: "Bash", ruleContent: "npm test" }],
      }),
    );
    expect(names(removed.allow)).not.toContain("Bash(npm test)");
  });

  it("once saved to dawg's file, a local edit only reaches Claude Code's local rules in memory", () => {
    const overlay = new RuleOverlay();
    const saved = {
      ...edit({
        type: "removeRules",
        behavior: "allow",
        destination: "localSettings",
        rules: [
          { toolName: "Bash", ruleContent: "touch local" },
          { toolName: "Bash", ruleContent: "touch local-claude" },
        ],
      }),
      claudeOnly: true,
    };
    // dawg's own rule stays in memory until the file is read again (it was written already).
    expect(names(overlay.apply(rules(), saved).allow)).toEqual([
      "Bash(touch flags)",
      "Bash(touch local)",
      "Bash(touch project)",
      "Bash(touch project-claude)",
      "Bash(touch user)",
      "Bash(touch user-claude)",
    ]);
  });

  it("keeps its edits over rules read again, and an add saved to the file is not kept twice", () => {
    const overlay = new RuleOverlay();
    const remove = edit({
      type: "removeRules",
      behavior: "deny",
      destination: "userSettings",
      rules: [{ toolName: "Read", ruleContent: ".env" }],
    });
    const add = edit({
      type: "addRules",
      behavior: "ask",
      destination: "session",
      rules: [{ toolName: "WebFetch" }],
    });
    let current = overlay.apply(rules(), remove);
    overlay.record(remove);
    current = overlay.apply(current, add);
    overlay.record(add);
    overlay.record({ ...add, level: "local", claudeOnly: true });
    expect(names(current.deny)).toEqual([]);
    const rebuilt = overlay.rebuild(rules());
    expect(names(rebuilt.deny)).toEqual([]);
    expect(names(rebuilt.ask)).toEqual(["WebFetch"]);
  });
});

describe("saving to the project's personal dawg file", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  it("adds, replaces and removes in .dawg/settings.local.json, keeping everything else", async () => {
    const project = await mkdtemp(path.join(tmpdir(), "dawg-rule-edits-"));
    roots.push(project);
    const file = path.join(project, ".dawg", "settings.local.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ env: { A: "1" }, permissions: { allow: ["Bash(touch a)"], ask: ["Edit"] } }),
    );
    const read = async () => JSON.parse(await readFile(file, "utf8"));
    const base = { level: "local" as const, claudeOnly: false };
    expect(
      await saveLocalEdit(project, { ...base, op: "add", list: "allow", rules: ["Bash(touch b)"] }),
    ).toBe(file);
    expect((await read()).permissions.allow).toEqual(["Bash(touch a)", "Bash(touch b)"]);
    await saveLocalEdit(project, {
      ...base,
      op: "remove",
      list: "allow",
      rules: ["Bash(touch a)"],
    });
    expect((await read()).permissions.allow).toEqual(["Bash(touch b)"]);
    await saveLocalEdit(project, { ...base, op: "replace", list: "ask", rules: ["Write"] });
    expect((await read()).permissions.ask).toEqual(["Write"]);
    // A list left empty goes; the rest of the file stays.
    await saveLocalEdit(project, { ...base, op: "replace", list: "allow", rules: [] });
    expect(await read()).toEqual({ env: { A: "1" }, permissions: { ask: ["Write"] } });
  });
});
