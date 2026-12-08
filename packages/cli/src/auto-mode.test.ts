/**
 * Auto mode in the terminal (Phase 5, round 7): Shift+Tab's cycle and the refusal when the sandbox
 * is off, the line under a call the safety check let run, and `dawg -p --permission-mode auto`,
 * where what the check would send to the person is denied with the reason in the call's result.
 * The `-p` cases run the real sandbox, so macOS only.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { EventPayload } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { closeTerminals, terminal } from "./__fixtures__/terminal.ts";
import { EXIT } from "./exit-codes.ts";
import { AUTO_MODE_NOTE, cycleMode, MODE_CYCLE, nextCliMode } from "./mode-cycle.ts";
import { autoModeLine } from "./render.ts";

const onMac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

/** The system text auto mode's check starts with: its requests get a lane of their own. */
const CHECK = "You are the safety check of dawg's auto mode";

let h: Harness | null = null;
afterEach(async () => {
  await closeTerminals();
  await h?.close();
  h = null;
});

describe("the Shift+Tab cycle", () => {
  it("goes default, acceptEdits, plan, auto and round again", () => {
    expect(MODE_CYCLE).toEqual(["default", "acceptEdits", "plan", "auto"]);
    expect(nextCliMode("default")).toBe("acceptEdits");
    expect(nextCliMode("acceptEdits")).toBe("plan");
    expect(nextCliMode("plan")).toBe("auto");
    expect(nextCliMode("auto")).toBe("default");
    // Bypass and dontAsk are never in the cycle: the next press goes to default.
    expect(nextCliMode("bypassPermissions")).toBe("default");
    expect(nextCliMode("dontAsk")).toBe("default");
    // Just refused: past auto to default.
    expect(nextCliMode("plan", true)).toBe("default");
  });

  it("says why a mode was refused, and nothing when it changed", async () => {
    const asked: string[] = [];
    expect(
      await cycleMode({
        mode: "default",
        skipAuto: false,
        setMode: async (mode) => asked.push(mode),
      }),
    ).toEqual({ next: "acceptEdits", refused: null });
    expect(
      await cycleMode({
        mode: "plan",
        skipAuto: false,
        setMode: async () => {
          throw new Error("Auto mode needs the sandbox on and working.");
        },
      }),
    ).toEqual({ next: "auto", refused: "Auto mode needs the sandbox on and working." });
    expect(asked).toEqual(["acceptEdits"]);
  });
});

describe("the line under a call", () => {
  const finished = (autoMode?: EventPayload<"tool.finished">["autoMode"]) =>
    ({
      toolCallId: "c1",
      toolName: "Write",
      outcome: "success",
      content: [],
      ...(autoMode === undefined ? {} : { autoMode }),
    }) as unknown as EventPayload<"tool.finished">;

  it("names what auto mode's check let run, and why", () => {
    expect(
      autoModeLine(
        finished({ decision: "allow", reason: "The person asked\nfor it.", answered: true }),
      ),
    ).toBe("  Allowed by auto mode: The person asked for it.");
    expect(
      autoModeLine(finished({ decision: "ask", reason: "Not asked for.", answered: true })),
    ).toBeNull();
    expect(autoModeLine(finished())).toBeNull();
  });
});

/** Interactive sessions name themselves after the first turn; titles get their own lane. */
function withLanes(replies: ScriptReply[], check: ScriptReply[] = []) {
  return {
    replies,
    lanes: {
      check: { match: { system: CHECK }, replies: check },
      title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] },
    },
  };
}

const verdict = (decision: "allow" | "ask", reason: string) =>
  text(JSON.stringify({ decision, reason }));

async function sandboxOn(harness: Harness): Promise<void> {
  await mkdir(harness.dawgHome, { recursive: true });
  await writeFile(
    path.join(harness.dawgHome, "settings.json"),
    JSON.stringify({ sandbox: { enabled: true } }),
  );
}

describe("Shift+Tab at the prompt", () => {
  it("cycles the mode, and says why auto mode is refused when the sandbox is off", async () => {
    h = await startHarness({ script: withLanes([]) });
    const t = terminal(h);
    // The prompt line is drawn once the session is ready for keys.
    await t.waitFor(/^> /);
    t.type("\u001b[Z");
    await t.waitFor("(mode: acceptEdits)");
    t.type("\u001b[Z");
    await t.waitFor("(mode: plan)");
    t.type("\u001b[Z");
    await t.waitFor("Auto mode needs the sandbox on and working. The sandbox is off.");
    expect(t.plain()).toContain("Shift+Tab again to go on to default mode.");
    expect(t.plain()).not.toContain("(mode: auto)");
    t.type("\u001b[Z");
    await t.waitFor("(mode: default)");
    t.end();
    expect(await t.exited).toBe(EXIT.ok);
  });

  it.skipIf(!onMac)("enters auto mode when the sandbox is on, and says what it is", async () => {
    h = await startHarness({ script: withLanes([]) });
    await sandboxOn(h);
    const t = terminal(h);
    // The prompt line is drawn once the session is ready for keys.
    await t.waitFor(/^> /);
    t.type("\u001b[Z\u001b[Z\u001b[Z");
    await t.waitFor("(mode: auto)");
    await t.waitFor(AUTO_MODE_NOTE);
    t.type("\u001b[Z");
    await t.waitFor("(mode: default)");
    t.end();
    expect(await t.exited).toBe(EXIT.ok);
  });
});

describe.skipIf(!onMac)("dawg -p --permission-mode auto", () => {
  const ci = ".github/workflows/ci.yml";

  it("runs what the check allows, and marks it with the reason", async () => {
    h = await startHarness({
      script: withLanes(
        [toolCall("Write", { file_path: ci, content: "on: push\n" }), text("Done.")],
        [verdict("allow", "The person asked for this workflow file.")],
      ),
    });
    const args = ["-p", "Add a CI workflow", "--permission-mode", "auto", "--verbose"];
    const result = await h.run([...args, "--endpoint", h.mock.baseUrl]);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toBe("Done.\n");
    expect(result.stderr).toContain(
      "Allowed by auto mode: The person asked for this workflow file.",
    );
    expect(existsSync(path.join(h.project, ci))).toBe(true);
  });

  it("denies what the check would send to the person, with the reason in the result", async () => {
    h = await startHarness({
      script: withLanes(
        [toolCall("Write", { file_path: ci, content: "on: push\n" }), text("Stopped.")],
        [verdict("ask", "Nobody asked for a CI change.")],
      ),
    });
    const args = ["-p", "Tidy the readme", "--permission-mode", "auto", "--verbose"];
    const result = await h.run([...args, "--endpoint", h.mock.baseUrl]);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toBe("Stopped.\n");
    expect(result.stderr).toContain("denied");
    expect(existsSync(path.join(h.project, ci))).toBe(false);
    // The model was told why, in the call's result.
    const toModel = JSON.stringify(h.mock.chatRequests.at(-1)?.body);
    expect(toModel).toContain("auto mode's safety check did not allow this call on its own");
    expect(toModel).toContain("(Nobody asked for a CI change)");
  });

  it("edits inside the project without asking the check", async () => {
    h = await startHarness({
      script: withLanes([toolCall("Write", { file_path: "a.txt", content: "a" }), text("Wrote.")]),
    });
    const result = await h.run([
      "-p",
      "Write a.txt",
      "--permission-mode",
      "auto",
      "--endpoint",
      h.mock.baseUrl,
    ]);
    expect(result.code).toBe(EXIT.ok);
    expect(existsSync(path.join(h.project, "a.txt"))).toBe(true);
    const checks = h.mock.chatRequests.filter((r) => JSON.stringify(r.body).includes(CHECK));
    expect(checks).toEqual([]);
  });
});
