import { describe, expect, it } from "vitest";
import { CODE_TOOLS, CORE_TOOLS, SCHEDULING_TOOLS, WEB_TOOLS } from "../tools/index.ts";
import { INTERACTIVE_TOOLS } from "../tools/interactive/index.ts";
import { renderToolGuidance } from "./guidance.ts";
import {
  choosePromptSet,
  getPromptSet,
  isPromptSetId,
  leavesOut,
  PROMPT_SET_IDS,
  type PromptSetId,
  promptSetLine,
  toolsInSet,
} from "./sets.ts";

const BUILT_IN = [
  ...CORE_TOOLS,
  ...INTERACTIVE_TOOLS,
  ...WEB_TOOLS,
  ...SCHEDULING_TOOLS,
  ...CODE_TOOLS,
];
const LEAN_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "TaskStop",
  "TodoWrite",
  "AskUserQuestion",
  "ExitPlanMode",
];

describe("the prompt sets", () => {
  it("are full and lean, known by id", () => {
    expect(PROMPT_SET_IDS).toEqual(["full", "lean"]);
    for (const id of PROMPT_SET_IDS) expect(getPromptSet(id).id).toBe(id);
    expect(isPromptSetId("lean")).toBe(true);
    for (const other of ["auto", "Lean", "", "toString", null, 1]) {
      expect(isPromptSetId(other), String(other)).toBe(false);
    }
  });

  it("full leaves nothing out", () => {
    const full = getPromptSet("full");
    expect(full).toMatchObject({ tools: "all", memory: true, skills: true, preview: true });
    expect(toolsInSet(full, BUILT_IN)).toBe(BUILT_IN);
    expect(leavesOut(full, "Agent")).toBe(false);
    expect(promptSetLine(full)).toBeNull();
  });

  it("lean offers ten built-in tools in the engine's order, and no memory, skills or preview", () => {
    const lean = getPromptSet("lean");
    expect(lean).toMatchObject({ memory: false, skills: false, preview: false });
    expect(toolsInSet(lean, BUILT_IN).map((tool) => tool.name)).toEqual(LEAN_TOOLS);
    for (const name of ["Agent", "Workflow", "LSP", "WebFetch", "EnterPlanMode"]) {
      expect(leavesOut(lean, name), name).toBe(true);
    }
    expect(leavesOut(lean, "Read")).toBe(false);
    expect(promptSetLine(lean)).toBe(
      "Prompt set: lean (fewer instructions and tools, for a small model)",
    );
  });

  it("a session without a set leaves nothing out", () => {
    expect(leavesOut(null, "Agent")).toBe(false);
    expect(promptSetLine(null)).toBeNull();
  });

  it("lean's tool guidance names no built-in tool it leaves out", () => {
    const guidance = renderToolGuidance(LEAN_TOOLS);
    for (const heading of ["# Using the tools", "# Task list", "# Plan mode", "# Questions"]) {
      expect(guidance).toContain(heading);
    }
    const left = BUILT_IN.map((tool) => tool.name).filter((name) => !LEAN_TOOLS.includes(name));
    for (const name of [...left, "Agent", "SendMessage", "Workflow", "Skill"]) {
      expect(guidance, name).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
  });
});

describe("choosing a set", () => {
  const choose = (
    over: { option?: PromptSetId; process?: string; settings?: string; profile?: PromptSetId } = {},
  ) =>
    choosePromptSet({
      option: over.option,
      environments: [{ DAWG_PROMPT_SET: over.process }, { DAWG_PROMPT_SET: over.settings }],
      profile: over.profile ?? "full",
    });

  it("goes by the option, the process's environment, the settings' env, then the profile", () => {
    expect(choose({ profile: "lean" }).id).toBe("lean");
    expect(choose({ profile: "lean", settings: "full" }).id).toBe("full");
    expect(choose({ profile: "full", settings: "full", process: "lean" }).id).toBe("lean");
    expect(choose({ option: "full", process: "lean", settings: "lean", profile: "lean" })).toEqual({
      id: "full",
      problem: null,
    });
  });

  it("auto is the profile's, over a later environment; an empty value says nothing", () => {
    expect(choose({ process: "auto", settings: "full", profile: "lean" }).id).toBe("lean");
    expect(choose({ process: " ", settings: "lean" }).id).toBe("lean");
    expect(choose({ process: " Lean " })).toEqual({ id: "lean", problem: null });
  });

  it("ignores a value it does not know, with one sentence, and goes on", () => {
    expect(choose({ process: "tiny", settings: "lean" })).toEqual({
      id: "lean",
      problem: 'DAWG_PROMPT_SET was ignored: it is set to "tiny", not to one of full, lean, auto.',
    });
    const both = choose({ process: "x".repeat(200), settings: "toString", profile: "lean" });
    expect(both.id).toBe("lean");
    expect(both.problem).toBe(
      `DAWG_PROMPT_SET was ignored: it is set to "${"x".repeat(40)}" and "toString", not to one of full, lean, auto.`,
    );
  });
});
