/**
 * Auto mode's project rule, round 9: a project's personal file that turns on
 * `sandbox.autoAllowBashIfSandboxed`, and the `allowed-tools` of a project's skill, do not let a
 * call skip the check, as a project's allow rules do not; the check is told what would have
 * allowed it. A rule the person's own file has too is theirs. Every other mode is unchanged.
 */
import type { PermissionMode } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import type {
  CommandSandboxPlan,
  PermissionDecision,
  PermissionState,
} from "../../contracts/permissions.ts";
import {
  emptyFs,
  localFile,
  makeState,
  PROJECT,
  projectFile,
  userFile,
} from "../__fixtures__/helpers.ts";
import { decidePermission } from "../decide.ts";
import { isProjectRule } from "./rules.ts";

const PROJECT_AUTO_ALLOW: CommandSandboxPlan = {
  run: "inside",
  autoAllow: true,
  autoAllowFromProject: `${PROJECT}/.dawg/settings.local.json`,
};
const OWN_AUTO_ALLOW: CommandSandboxPlan = { run: "inside", autoAllow: true };

const command = (sandbox: CommandSandboxPlan, text = "make release") => ({
  toolName: "Bash",
  subject: { kind: "command" as const, command: text, cwd: PROJECT, sandbox },
});

function decideIn(
  mode: PermissionMode,
  query: ReturnType<typeof command>,
  rules: Partial<PermissionState["rules"]> = {},
): PermissionDecision {
  const state: PermissionState = {
    ...makeState({ mode }),
    rules: { allow: rules.allow ?? [], ask: rules.ask ?? [], deny: rules.deny ?? [] },
  };
  return decidePermission(query, state, { fs: emptyFs });
}

const checked = (d: PermissionDecision) => d.behavior === "ask" && d.classifiable === true;

describe("sandbox.autoAllowBashIfSandboxed from a project's personal file", () => {
  it("in auto mode, sends the command to the check and says what would have allowed it", () => {
    const d = decideIn("auto", command(PROJECT_AUTO_ALLOW));
    expect(checked(d)).toBe(true);
    expect(d.behavior === "ask" && d.autoContext?.why).toMatch(
      /the project's own settings turn on sandbox\.autoAllowBashIfSandboxed \(in \.dawg\/settings\.local\.json\), but a project's settings do not let a command skip auto mode's check$/,
    );
  });

  it("from the person's own file, still allows in auto mode", () => {
    const d = decideIn("auto", command(OWN_AUTO_ALLOW));
    expect(d).toMatchObject({ behavior: "allow", reason: { type: "sandbox" } });
  });

  it("works as before in every other mode", () => {
    for (const mode of ["default", "acceptEdits", "dontAsk"] as const) {
      expect(decideIn(mode, command(PROJECT_AUTO_ALLOW))).toMatchObject({
        behavior: "allow",
        reason: { type: "sandbox" },
      });
    }
  });

  it("never loosens what deny rules and protected paths decide", () => {
    const denied = decideIn("auto", command(PROJECT_AUTO_ALLOW), {
      deny: [{ rule: "Bash(make release)", from: userFile }],
    });
    expect(denied.behavior).toBe("deny");
    const removal = decideIn("auto", command(PROJECT_AUTO_ALLOW, "rm -rf /"));
    expect(removal.behavior === "ask" && removal.classifiable).not.toBe(true);
  });
});

describe("a project's skill's allowed-tools", () => {
  const skillRule = (source: "project" | "local") => ({
    rule: "Bash(make release)",
    from: {
      source,
      origin: "claude" as const,
      path: `${PROJECT}/.claude/skills/release/SKILL.md`,
      skill: "release",
    },
  });
  const INSIDE: CommandSandboxPlan = { run: "inside", autoAllow: false };

  it("are a project's rules: in auto mode the call goes to the check, which is told so", () => {
    for (const source of ["project", "local"] as const) {
      expect(isProjectRule(skillRule(source))).toBe(true);
      const d = decideIn("auto", command(INSIDE), { allow: [skillRule(source)] });
      expect(checked(d)).toBe(true);
      expect(d.behavior === "ask" && d.autoContext?.why).toMatch(
        /the project's skill \/release allows it \(Bash\(make release\) in \.claude\/skills\/release\/SKILL\.md\), but what a project's skills allow does not let a call skip auto mode's check$/,
      );
    }
  });

  it("still allow the call in default mode, as the skill was approved", () => {
    const d = decideIn("default", command(INSIDE), { allow: [skillRule("project")] });
    expect(d.behavior).toBe("allow");
  });

  it("a skill the person wrote grants as the session does", () => {
    const own = {
      rule: "Bash(make release)",
      from: { source: "session" as const, origin: null, path: null },
    };
    expect(decideIn("auto", command(INSIDE), { allow: [own] }).behavior).toBe("allow");
  });
});

describe("a rule in a project's file and the person's own", () => {
  const INSIDE: CommandSandboxPlan = { run: "inside", autoAllow: false };

  it("is the person's: it allows in auto mode", () => {
    const shared = {
      rule: "Bash(make release)",
      from: projectFile,
      ownCopy: userFile,
    };
    expect(isProjectRule(shared)).toBe(false);
    expect(decideIn("auto", command(INSIDE), { allow: [shared] }).behavior).toBe("allow");
  });

  it("without the person's copy it is the project's", () => {
    const theirs = { rule: "Bash(make release)", from: localFile };
    expect(checked(decideIn("auto", command(INSIDE), { allow: [theirs] }))).toBe(true);
  });
});
