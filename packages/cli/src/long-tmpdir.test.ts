/**
 * With a TMPDIR of 150 characters (Phase 6, milestone 20): a dawg's file tools and commands work,
 * and so do a coding session's sandboxed commands, through the real command. The sandbox's socket
 * had too long a path there, and every one of them failed with "listen EINVAL".
 */
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DawgStore, SandboxHost } from "@dawg/engine";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";

const sandboxRuns = new SandboxHost().availability().available;

let h: Harness;
afterEach(() => h?.close());

/** A temporary folder whose path has 150 characters. */
async function deepFolder(): Promise<string> {
  const deep = path.join(h.root, "t").padEnd(150, "t");
  await mkdir(deep);
  return deep;
}

describe.skipIf(!sandboxRuns)("a TMPDIR of 150 characters", () => {
  it("lets a dawg's file tools and commands work", async () => {
    h = await startHarness({
      script: {
        replies: [
          toolCall("Write", { file_path: "note.txt", content: "from a deep folder\n" }),
          toolCall("Read", { file_path: "note.txt" }),
          toolCall("Bash", { command: "cat note.txt > copy.txt", description: "Copy" }),
          text("All done."),
        ],
        lanes: { title: { match: { hasTools: false }, replies: [text("A note")] } },
      },
      mock: { contextWindow: 100_000 },
    });
    const { record } = await new DawgStore({ dataRoot: h.dawgHome }).create({
      name: "Rex",
      role: "Builder",
      description: "Writes notes.",
    });
    const TMPDIR = await deepFolder();
    const args = ["dawgs", "chat", "rex", "Write it", "--endpoint", h.mock.baseUrl];
    const ran = await h.run(args, { env: { TMPDIR } });
    expect(ran.stdout + ran.stderr).not.toMatch(/EINVAL|failed/);
    expect(ran.stdout).toContain("All done.");
    const home = path.join(h.dawgHome, "dawgs", record.id, "home");
    expect(await readFile(path.join(home, "copy.txt"), "utf8")).toBe("from a deep folder\n");
    expect(await readdir(TMPDIR)).toEqual([]);
  });

  it("lets a coding session's sandboxed commands work", async () => {
    h = await startHarness({
      script: {
        replies: [
          toolCall("Bash", { command: "echo in the sandbox > made.txt", description: "Write" }),
          text("Made."),
        ],
        lanes: { title: { match: { hasTools: false }, replies: [text("A file")] } },
      },
      mock: { contextWindow: 100_000 },
    });
    const TMPDIR = await deepFolder();
    const args = ["-p", "Make it", "--sandbox", "--endpoint", h.mock.baseUrl];
    const ran = await h.run(
      [...args, "--permission-mode", "acceptEdits", "--allowedTools", "Bash"],
      { env: { TMPDIR } },
    );
    expect(ran.stdout + ran.stderr).toBe("Made.\n");
    expect(await readFile(path.join(h.project, "made.txt"), "utf8")).toBe("in the sandbox\n");
    expect(await readdir(TMPDIR)).toEqual([]);
  });
});
