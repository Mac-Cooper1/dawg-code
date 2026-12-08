/**
 * Round 6 review: Monitor runs a shell command through exactly Bash's checks, so the person's
 * hooks for Bash see it too. A hook whose matcher picks "Bash" fires for a Monitor call (with
 * `tool_name` "Monitor" and the same `tool_input.command`), one that picks "Monitor" fires as
 * before, and one that picks both runs once.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  expect(h?.problems ?? []).toEqual([]);
  await h?.close();
  h = null;
});

const ask = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** The person's guard against `rm`, as the hooks guide writes one, inline. */
const BLOCK_RM = `input=$(cat); case "$input" in *'"command":"rm '*) echo "rm is not allowed here" >&2; exit 2 ;; esac; exit 0`;

async function withUserHooks(
  hooks: Record<string, unknown>,
  script: Parameters<typeof startHarness>[0],
) {
  h = await startHarness(script);
  const file = path.join(h.home, ".dawg", "settings.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ hooks }));
  return h;
}

describe("hooks for Monitor", () => {
  it("a PreToolUse guard on Bash blocks the same command run as a monitor", async () => {
    const harness = await withUserHooks(
      { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: BLOCK_RM }] }] },
      {
        files: { "keep.txt": "precious\n" },
        script: [
          toolCall("Monitor", { description: "cleanup", command: "rm keep.txt; sleep 30" }),
          text("It was refused."),
        ],
      },
    );
    const session = await harness.engine.createSession({
      cwd: harness.project,
      mode: "bypassPermissions",
    });
    await session.run(ask("watch the cleanup"));
    expect(await exists(path.join(harness.project, "keep.txt"))).toBe(true);
    const finished = harness.ofType(session.id, "tool.finished")[0];
    expect(finished?.payload).toMatchObject({ toolName: "Monitor", outcome: "denied" });
    expect(JSON.stringify(finished?.payload.content)).toContain("rm is not allowed here");
    expect(harness.ofType(session.id, "hook.ran")[0]?.payload).toMatchObject({
      outcome: "blocked",
      hook: { event: "PreToolUse", matcher: "Bash" },
    });
  });

  it("gives the hook tool_name Monitor and the command; a hook for both runs once", async () => {
    // Matching hooks run at once, so each writes a file of its own: lines appended to one file
    // by several could run together.
    const harness = await withUserHooks(
      {
        PreToolUse: [
          // Picks both names: runs once.
          {
            matcher: "Bash|Monitor",
            hooks: [{ type: "command", command: "cat >> both.jsonl; echo >> both.jsonl" }],
          },
          { matcher: "Bash", hooks: [{ type: "command", command: "echo ran >> bash-only.txt" }] },
          {
            matcher: "Monitor",
            hooks: [{ type: "command", command: "echo ran >> monitor-only.txt" }],
          },
          { matcher: "Write", hooks: [{ type: "command", command: "echo ran >> write.txt" }] },
        ],
      },
      {
        script: [
          toolCall("Monitor", { description: "log", command: "echo ready; sleep 30" }),
          text("Watching."),
        ],
      },
    );
    const session = await harness.engine.createSession({
      cwd: harness.project,
      mode: "bypassPermissions",
    });
    await session.run(ask("watch it"));
    const task = harness.ofType(session.id, "background.updated")[0]?.payload.task as
      | { taskId: string }
      | undefined;
    if (task !== undefined) await session.stopBackground(task.taskId);
    const lines = async (file: string) =>
      (await readFile(path.join(harness.project, file), "utf8"))
        .split("\n")
        .filter((l) => l.trim() !== "");
    // The Bash hook and the Monitor hook ran once each with the Monitor call; Write's did not.
    expect(await lines("bash-only.txt")).toEqual(["ran"]);
    expect(await lines("monitor-only.txt")).toEqual(["ran"]);
    expect(await exists(path.join(harness.project, "write.txt"))).toBe(false);
    const inputs = (await lines("both.jsonl")).map((l) => JSON.parse(l));
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      hook_event_name: "PreToolUse",
      tool_name: "Monitor",
      tool_input: { command: "echo ready; sleep 30" },
    });
    expect(harness.ofType(session.id, "hook.ran")).toHaveLength(3);
  });
});
