/** InstructionsLoaded inputs for each kind of instruction file and load (hooks reference). */
import type { InstructionFile } from "@dawg/compat";
import { describe, expect, it } from "vitest";
import { instructionLoads } from "./instructions.ts";

const file = (overrides: Partial<InstructionFile>): InstructionFile => ({
  path: "/p/CLAUDE.md",
  kind: "project",
  content: "x",
  imports: [],
  size: 1,
  paths: null,
  ...overrides,
});

describe("instructionLoads", () => {
  it("at session start: each file with its memory type, then what it imports as include", () => {
    const loads = instructionLoads(
      [
        file({ path: "/h/.claude/CLAUDE.md", kind: "user" }),
        file({ path: "/p/CLAUDE.md", imports: ["/p/docs/a.md", "/p/docs/b.md", "/p/docs/a.md"] }),
        file({ path: "/p/CLAUDE.local.md", kind: "local" }),
        file({ path: "/p/.claude/rules/style.md", kind: "project-rule" }),
        file({ path: "/h/.claude/rules/mine.md", kind: "user-rule" }),
      ],
      "session_start",
      { turnId: null },
    );
    expect(loads).toEqual([
      {
        filePath: "/h/.claude/CLAUDE.md",
        memoryType: "User",
        loadReason: "session_start",
        turnId: null,
      },
      {
        filePath: "/p/CLAUDE.md",
        memoryType: "Project",
        loadReason: "session_start",
        turnId: null,
      },
      {
        filePath: "/p/docs/a.md",
        memoryType: "Project",
        loadReason: "include",
        parentFilePath: "/p/CLAUDE.md",
        turnId: null,
      },
      {
        filePath: "/p/docs/b.md",
        memoryType: "Project",
        loadReason: "include",
        parentFilePath: "/p/CLAUDE.md",
        turnId: null,
      },
      {
        filePath: "/p/CLAUDE.local.md",
        memoryType: "Local",
        loadReason: "session_start",
        turnId: null,
      },
      {
        filePath: "/p/.claude/rules/style.md",
        memoryType: "Project",
        loadReason: "session_start",
        turnId: null,
      },
      {
        filePath: "/h/.claude/rules/mine.md",
        memoryType: "User",
        loadReason: "session_start",
        turnId: null,
      },
    ]);
  });

  it("skips AGENTS.md read directly, as Claude Code does", () => {
    expect(
      instructionLoads([file({ path: "/p/AGENTS.md", kind: "agents" })], "compact", {
        turnId: "t1",
      }),
    ).toEqual([]);
  });

  it("lazy loads: nested_traversal with the trigger, path_glob_match with the globs too", () => {
    const loads = instructionLoads(
      [
        file({ path: "/p/src/CLAUDE.md" }),
        file({ path: "/p/.claude/rules/ts.md", kind: "project-rule", paths: ["src/**/*.ts"] }),
      ],
      "lazy",
      { turnId: "t2", trigger: "/p/src/app.ts" },
    );
    expect(loads).toEqual([
      {
        filePath: "/p/src/CLAUDE.md",
        memoryType: "Project",
        loadReason: "nested_traversal",
        triggerFilePath: "/p/src/app.ts",
        turnId: "t2",
      },
      {
        filePath: "/p/.claude/rules/ts.md",
        memoryType: "Project",
        loadReason: "path_glob_match",
        globs: ["src/**/*.ts"],
        triggerFilePath: "/p/src/app.ts",
        turnId: "t2",
      },
    ]);
  });

  it("after a compaction every file loads again as compact", () => {
    expect(instructionLoads([file({})], "compact", { turnId: "t3" })).toEqual([
      { filePath: "/p/CLAUDE.md", memoryType: "Project", loadReason: "compact", turnId: "t3" },
    ]);
  });
});
