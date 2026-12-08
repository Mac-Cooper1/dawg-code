/**
 * What `dawg auto-mode` shows: the lists under their settings names, the person's own entries,
 * the lists that replace dawg's defaults, and rules picked by label.
 */
import type { AutoModeSettings } from "@dawg/compat";
import { describe, expect, it } from "vitest";
import { DEFAULT_LISTS, resolveAutoModeLists } from "./defaults.ts";
import {
  autoModeListsAsDocumented,
  autoModeListsWithoutDefaults,
  autoModeRuleLabel,
  customAutoModeEntries,
  matchAutoModeLabel,
} from "./inspect.ts";

function settings(partial: Partial<AutoModeSettings>): AutoModeSettings {
  return {
    environment: null,
    allow: null,
    softDeny: null,
    hardDeny: null,
    classifyAllShell: false,
    disabled: false,
    ...partial,
  };
}

describe("the lists as documented", () => {
  it("names them as settings files do, in the docs' order, each a copy", () => {
    const shown = autoModeListsAsDocumented(DEFAULT_LISTS);
    expect(Object.keys(shown)).toEqual(["allow", "soft_deny", "hard_deny", "environment"]);
    expect(shown.soft_deny).toEqual(DEFAULT_LISTS.softDeny);
    expect(shown.hard_deny).toEqual(DEFAULT_LISTS.hardDeny);
    shown.allow.push("changed");
    expect(DEFAULT_LISTS.allow).not.toContain("changed");
  });

  it("shows $defaults spliced where the person put it, as the check reads it", () => {
    const lists = resolveAutoModeLists(
      settings({ environment: ["Mine first", "$defaults", "Mine last"], allow: ["Only mine"] }),
    );
    const shown = autoModeListsAsDocumented(lists);
    expect(shown.environment).toEqual(["Mine first", ...DEFAULT_LISTS.environment, "Mine last"]);
    expect(shown.allow).toEqual(["Only mine"]);
    expect(shown.soft_deny).toEqual(DEFAULT_LISTS.softDeny);
  });
});

describe("the person's own entries", () => {
  it("leaves out $defaults and numbers each list from 1", () => {
    expect(
      customAutoModeEntries(
        settings({
          environment: ["$defaults", "Source control: git.example.com/acme"],
          allow: ["A", " $defaults ", "B"],
          hardDeny: ["$defaults"],
        }),
      ),
    ).toEqual([
      { list: "allow", n: 1, text: "A" },
      { list: "allow", n: 2, text: "B" },
      { list: "environment", n: 1, text: "Source control: git.example.com/acme" },
    ]);
  });

  it("has none without settings or with only markers", () => {
    expect(customAutoModeEntries(undefined)).toEqual([]);
    expect(customAutoModeEntries(settings({ allow: ["$defaults"] }))).toEqual([]);
  });

  it("knows which lists replace the defaults", () => {
    expect(
      autoModeListsWithoutDefaults(
        settings({ allow: ["Mine"], softDeny: ["$defaults", "Mine"], hardDeny: [] }),
      ),
    ).toEqual(["allow", "hard_deny"]);
    expect(autoModeListsWithoutDefaults(undefined)).toEqual([]);
  });
});

describe("labels", () => {
  it("is the words before the first colon, or a rule's opening words", () => {
    expect(autoModeRuleLabel("Destroying work: deleting files")).toBe("Destroying work");
    expect(
      autoModeRuleLabel("Starting the project's own development server or test services"),
    ).toBe("Starting the project's own development server…");
    expect(autoModeRuleLabel("Short rule")).toBe("Short rule");
  });

  it("picks rules by a prefix of their label in any case, every list kept", () => {
    const lists = autoModeListsAsDocumented(DEFAULT_LISTS);
    const picked = matchAutoModeLabel(lists, "  destroying WORK ");
    expect(picked.soft_deny).toHaveLength(1);
    expect(picked.soft_deny[0]).toMatch(/^Destroying work: /);
    expect(picked).toEqual({
      allow: [],
      soft_deny: picked.soft_deny,
      hard_deny: [],
      environment: [],
    });
    // A start that runs past the label into the wording still picks it.
    expect(matchAutoModeLabel(lists, "Destroying work: deleting").soft_deny).toHaveLength(1);
    // A prefix several rules share picks each, wherever they are.
    const installing = matchAutoModeLabel(lists, "installing");
    expect(installing.allow).toHaveLength(1);
    expect(installing.soft_deny).toHaveLength(1);
  });

  it("matches nothing for an empty prefix or an unknown label", () => {
    const lists = autoModeListsAsDocumented(DEFAULT_LISTS);
    for (const prefix of ["", "   ", "Git Destructive"]) {
      const picked = matchAutoModeLabel(lists, prefix);
      expect(Object.values(picked).flat()).toEqual([]);
    }
  });

  it("finds every default rule by its own label", () => {
    const lists = autoModeListsAsDocumented(DEFAULT_LISTS);
    for (const [key, rules] of Object.entries(lists)) {
      for (const rule of rules) {
        const label = autoModeRuleLabel(rule).replace(/…$/, "");
        expect(matchAutoModeLabel(lists, label)[key as keyof typeof lists]).toContain(rule);
      }
    }
  });
});
