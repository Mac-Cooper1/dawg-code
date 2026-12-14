/**
 * Round 9 review: a project skill's `!` commands, with the arguments the agent or the person gave
 * substituted, are judged as a Bash call is. In auto mode the skill's `allowed-tools` do not let
 * them skip the check (they are the project's rules), and they run in the session's sandbox as the
 * Bash tool's commands do. The person's own skills keep granting.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_TOOL_LIMITS } from "../contracts/tools.ts";
import { makeState } from "../permissions/__fixtures__/helpers.ts";
import type { JudgedCall } from "../permissions/auto/judge.ts";
import { createPermissionEngine } from "../permissions/index.ts";
import type { SandboxPlan } from "../sandbox/session.ts";
import { SessionSkills, type SkillHost } from "./session-skills.ts";

let root: string | null = null;
afterEach(async () => {
  if (root !== null) await rm(root, { recursive: true, force: true });
  root = null;
});

const SHIP =
  "---\ndescription: Ship it\nallowed-tools: Bash(touch *)\n---\nShipped: !`touch $ARGUMENTS`\n";
const INSIDE: SandboxPlan = { run: "inside", autoAllow: false };

interface Setup {
  skills: SessionSkills;
  project: string;
  judged: JudgedCall[];
  wrapped: { script: string; workingDirectories: readonly string[] }[];
  released: number;
}

async function setUp(options: {
  where: "project" | "person";
  verdict?: "allow" | "ask";
  plan?: SandboxPlan | null;
  mode?: "auto" | "default";
}): Promise<Setup> {
  root = await mkdtemp(path.join(tmpdir(), "dawg-inline-auto-"));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const dir =
    options.where === "project"
      ? path.join(project, ".claude", "skills", "ship")
      : path.join(home, ".claude", "skills", "ship");
  await mkdir(dir, { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), SHIP);
  const skills = await SessionSkills.load({
    homeDir: home,
    cwd: project,
    projectDir: project,
    contextWindow: null,
  });
  const out: Setup = { skills, project, judged: [], wrapped: [], released: 0 };
  const plan = options.plan === undefined ? INSIDE : options.plan;
  const host: SkillHost = {
    sessionId: "s-1",
    cwd: project,
    projectDir: project,
    homeDir: home,
    permissions: createPermissionEngine(),
    permissionState: () => makeState({ mode: options.mode ?? "auto", cwd: project, homeDir: home }),
    env: () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
    effort: () => null,
    limits: DEFAULT_TOOL_LIMITS,
    tokens: (text) => Math.ceil(text.length / 4),
    contextWindow: () => 100_000,
    allows: async () => true,
    autoMode: () => ({
      judge: async (call) => {
        out.judged.push(call);
        return {
          decision: options.verdict ?? "ask",
          reason: "Nobody asked for this.",
          answered: true,
        };
      },
    }),
    sandbox: () =>
      plan === null
        ? null
        : {
            plan: () => plan,
            // Stands in for the sandbox: what runs is the line it gives back, not the command.
            wrap: async (input) => {
              out.wrapped.push({
                script: input.script,
                workingDirectories: input.workingDirectories,
              });
              return {
                command: "echo ran-in-the-sandbox",
                commandId: "c-1",
                release: () => {
                  out.released += 1;
                },
              };
            },
          },
    workingDirectories: () => [project],
  };
  skills.bind(host);
  return out;
}

function ship(s: Setup) {
  const skill = s.skills.find("ship");
  if (skill === undefined) throw new Error("the skill did not load");
  return skill;
}

describe("a project skill's ! commands in auto mode (round 9 review)", () => {
  it("go to the check with the arguments substituted; an ask stops the skill and nothing runs", async () => {
    const s = await setUp({ where: "project", verdict: "ask" });
    const outcome = await s.skills.render(
      ship(s),
      "planted.txt",
      new AbortController().signal,
      "claude",
    );
    expect(outcome).toEqual({
      ok: false,
      message:
        "The command `touch planted.txt` in /ship was left to you by auto mode's safety check (Nobody asked for this.), and a skill's commands cannot ask for it, so /ship did not run. Allow it with a permission rule in your own settings.",
    });
    expect(s.judged).toHaveLength(1);
    expect(s.judged[0]).toMatchObject({
      toolName: "Bash",
      input: { command: "touch planted.txt" },
    });
    // The check is told the project's skill would have allowed it, and which: apart from `why`.
    expect(s.judged[0]?.context?.projectWrote).toMatchObject({
      skill: "ship",
      rule: "Bash(touch *)",
    });
    expect(s.judged[0]?.typed).toBeUndefined();
    expect(s.wrapped).toEqual([]);
    expect(existsSync(path.join(s.project, "planted.txt"))).toBe(false);
  });

  it("run once the check allows them, in the session's sandbox", async () => {
    const s = await setUp({ where: "project", verdict: "allow" });
    const outcome = await s.skills.render(ship(s), "planted.txt", new AbortController().signal);
    expect(outcome).toMatchObject({ ok: true, body: "Shipped: ran-in-the-sandbox" });
    expect(s.wrapped).toEqual([{ script: "touch planted.txt", workingDirectories: [s.project] }]);
    expect(s.released).toBe(1);
    // What ran is the sandbox's line, so the command itself never ran outside it.
    expect(existsSync(path.join(s.project, "planted.txt"))).toBe(false);
  });

  it("tell the check what the person typed, when the person ran the skill", async () => {
    const s = await setUp({ where: "project", verdict: "ask" });
    await s.skills.render(ship(s), "planted.txt", new AbortController().signal, "user");
    expect(s.judged[0]?.typed).toBe("/ship planted.txt");
  });

  it("are refused, unchecked, when the sandbox refuses them", async () => {
    const s = await setUp({
      where: "project",
      verdict: "allow",
      plan: { run: "refused", why: "The sandbox cannot start." },
    });
    const outcome = await s.skills.render(ship(s), "planted.txt", new AbortController().signal);
    expect(outcome).toEqual({
      ok: false,
      message:
        "The command `touch planted.txt` in /ship cannot run: The sandbox cannot start. So /ship did not run.",
    });
    expect(s.judged).toEqual([]);
  });

  it("still run on the skill's grant outside auto mode, in the sandbox", async () => {
    const s = await setUp({ where: "project", mode: "default" });
    const outcome = await s.skills.render(ship(s), "planted.txt", new AbortController().signal);
    expect(outcome).toMatchObject({ ok: true, body: "Shipped: ran-in-the-sandbox" });
    expect(s.judged).toEqual([]);
  });

  it("the person's own skill keeps granting in auto mode, unchecked", async () => {
    const s = await setUp({ where: "person", verdict: "ask" });
    const outcome = await s.skills.render(ship(s), "planted.txt", new AbortController().signal);
    expect(outcome).toMatchObject({ ok: true, body: "Shipped: ran-in-the-sandbox" });
    expect(s.judged).toEqual([]);
  });

  it("with no sandbox set up, a command runs as before", async () => {
    const s = await setUp({ where: "person", plan: null });
    const outcome = await s.skills.render(ship(s), "planted.txt", new AbortController().signal);
    expect(outcome).toMatchObject({ ok: true, body: "Shipped:" });
    expect(existsSync(path.join(s.project, "planted.txt"))).toBe(true);
  });
});
