/**
 * Phase 6, milestone 6 (review): in a terminal, a teammate's ask raised in the chat that started
 * its chain says whose it is, and the first-handoff card says what was asked and what "always"
 * keeps, each dawg named with its handle.
 */
import type { PermissionRequest } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { permissionLines } from "./render.ts";

const base: PermissionRequest = {
  requestId: "r1",
  toolCallId: "c1",
  toolName: "Write",
  input: { file_path: "/p/notes.md", content: "x" },
  title: "Edit /p/notes.md",
  reason: "It is outside the dawg's own folders.",
  suggestions: [],
};

describe("a handoff's requests in a terminal", () => {
  it("names the teammate whose ask it is, not the chat's dawg", () => {
    const lines = permissionLines(
      { ...base, askedBy: { id: "d-scout001", name: "Scout", handle: "scout" } },
      "/p",
    );
    expect(lines[0]).toBe("Permission needed, asked by Scout (@scout): Edit /p/notes.md");
  });

  it("shows the first-handoff card whole, with what was asked written out", () => {
    const lines = permissionLines(
      {
        ...base,
        toolName: "DawgSend",
        input: { to: "scout", message: "Find it" },
        title: "Let Rex (@rex) hand work to Scout (@scout)?",
        reason: "Scout works in its own folder, under its own limits.",
        dawgGrant: {
          from: { id: "d-rex00001", name: "Rex", handle: "rex" },
          to: { id: "d-scout001", name: "Scout", handle: "scout" },
          message: "Find it​ now",
        },
      },
      "/p",
    );
    expect(lines[0]).toBe("Permission needed: Let Rex (@rex) hand work to Scout (@scout)?");
    expect(lines[1]).toContain("Rex asked: Find it");
    expect(lines[1]).not.toContain("​");
    expect(lines.join("\n")).toContain("dawg dawgs revoke rex --dawg scout");
    expect(lines.join("\n")).not.toContain("DawgSend");
  });
});
