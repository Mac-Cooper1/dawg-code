/**
 * How a query ends, and what it leaves behind: nothing. Interrupting, aborting and stopping
 * early all close the session and stop the engine and what it started; sessions resume and
 * continue; queries side by side keep to themselves; the library stays silent and leaves the
 * caller's process alone.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stalled, text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  alive,
  collect,
  engineProcesses,
  eventually,
  type Harness,
  startHarness,
} from "./__fixtures__/harness.ts";
import { AbortError, query } from "./index.ts";
import type { SDKMessage, SDKResultMessage, SDKUserMessage } from "./types.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

const user = (content: string): SDKUserMessage => ({
  type: "user",
  message: { role: "user", content },
  parent_tool_use_id: null,
});

/** A turn that starts a background command (its pid in bg.pid), then waits on the model. */
const backgroundThenStall = () => [
  toolCall("Bash", { command: "echo $$ > bg.pid; exec sleep 300", run_in_background: true }),
  stalled(text("never finished"), 1),
];

async function backgroundPid(harness: Harness): Promise<number> {
  const file = path.join(harness.project, "bg.pid");
  await eventually(() => exists(file));
  let pid = Number.NaN;
  await eventually(async () => {
    pid = Number((await readFile(file, "utf8")).trim());
    return Number.isInteger(pid) && pid > 0;
  });
  return pid;
}

/** The session can be opened again: nothing still holds it. */
async function resumable(harness: Harness, sessionId: string): Promise<void> {
  harness.mock.addReplies(text("Back again."));
  const again = await collect(
    query({ prompt: "Are you there?", options: harness.options({ resume: sessionId }) }),
  );
  expect(again.error).toBeNull();
  expect(again.result).toMatchObject({ subtype: "success", session_id: sessionId });
}

const allowShell = { allowedTools: ["Bash"], permissionMode: "acceptEdits" as const };

describe("ending a query", () => {
  it("interrupt() stops the turn: an error result, no throw, nothing left running", async () => {
    h = await startHarness({ script: backgroundThenStall() });
    const q = query({ prompt: "Start a server", options: h.options(allowShell) });
    const messages: SDKMessage[] = [];
    let interrupted = false;
    for await (const message of q) {
      messages.push(message);
      if (message.type === "user" && !interrupted) {
        interrupted = true;
        await backgroundPid(h);
        await eventually(() => h?.mock.chatRequests.length === 2);
        await q.interrupt();
      }
    }
    const result = messages.at(-1) as SDKResultMessage;
    expect(result).toMatchObject({ type: "result", subtype: "error_during_execution" });
    expect(await engineProcesses()).toEqual([]);
    expect(alive(await backgroundPid(h))).toBe(false);
    await resumable(h, result.session_id);
  });

  it("aborting the controller throws AbortError and stops everything", async () => {
    h = await startHarness({ script: backgroundThenStall() });
    const controller = new AbortController();
    const q = query({
      prompt: "Start a server",
      options: h.options({ ...allowShell, abortController: controller }),
    });
    let sessionId = "";
    let error: unknown = null;
    try {
      for await (const message of q) {
        if (message.type === "system") sessionId = message.session_id;
        if (message.type === "user") {
          await backgroundPid(h);
          // The stalled reply must be the aborted engine's: aborted any sooner, it would wait in
          // the script for the resumed session's request, which would then never finish.
          await eventually(() => h?.mock.chatRequests.length === 2);
          controller.abort();
        }
      }
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AbortError);
    expect(await engineProcesses()).toEqual([]);
    expect(alive(await backgroundPid(h))).toBe(false);
    await resumable(h, sessionId);
  });

  it("an aborted controller stops a query before it starts anything", async () => {
    h = await startHarness();
    const controller = new AbortController();
    controller.abort();
    const { error, messages } = await collect(
      query({ prompt: "Hi", options: h.options({ abortController: controller }) }),
    );
    expect(error).toBeInstanceOf(AbortError);
    expect(messages).toEqual([]);
    expect(h.mock.requests).toHaveLength(0);
  });

  it("breaking out of the loop stops everything before the loop ends", async () => {
    h = await startHarness({ script: backgroundThenStall() });
    let sessionId = "";
    for await (const message of query({
      prompt: "Start a server",
      options: h.options(allowShell),
    })) {
      if (message.type === "system") sessionId = message.session_id;
      if (message.type === "user") {
        await backgroundPid(h);
        // As above: the stalled reply goes to this engine, not the resumed session's.
        await eventually(() => h?.mock.chatRequests.length === 2);
        break;
      }
    }
    expect(await engineProcesses()).toEqual([]);
    expect(alive(await backgroundPid(h))).toBe(false);
    await resumable(h, sessionId);
  });

  it("close() ends the query at once; the generator then finishes", async () => {
    h = await startHarness({ script: [stalled(text("never"), 1)] });
    const q = query({ prompt: "Hi", options: h.options() });
    const first = await q.next();
    expect(first.value).toMatchObject({ type: "system", subtype: "init" });
    q.close();
    expect(await q.next()).toEqual({ value: undefined, done: true });
    await eventually(async () => (await engineProcesses()).length === 0);
  });
});

describe("sessions", () => {
  // Four queries, each starting an engine: on a busy machine that takes longer than one does.
  it("resume and continue reopen a session with its history; forkSession copies it", async () => {
    h = await startHarness({
      script: [text("First answer."), text("Second."), text("Third."), text("Fourth.")],
    });
    const first = await collect(query({ prompt: "Remember 42", options: h.options() }));
    const id = first.result?.session_id as string;

    const resumed = await collect(
      query({ prompt: "What number?", options: h.options({ resume: id }) }),
    );
    expect(resumed.result?.session_id).toBe(id);
    expect(JSON.stringify(h.mock.messages(1))).toContain("Remember 42");

    const continued = await collect(
      query({ prompt: "And again?", options: h.options({ continue: true }) }),
    );
    expect(continued.result?.session_id).toBe(id);
    expect(JSON.stringify(h.mock.messages(2))).toContain("What number?");

    const forked = await collect(
      query({ prompt: "In a copy", options: h.options({ resume: id, forkSession: true }) }),
    );
    expect(forked.error).toBeNull();
    expect(forked.result?.session_id).not.toBe(id);
    expect(JSON.stringify(h.mock.messages(3))).toContain("And again?");
  }, 90_000);

  it("streaming input runs one turn per message, and the mode can change between them", async () => {
    h = await startHarness({
      script: [
        toolCall("Write", { file_path: "a.txt", content: "a" }),
        text("Could not."),
        toolCall("Write", { file_path: "a.txt", content: "a" }),
        text("Wrote it."),
      ],
    });
    let q: ReturnType<typeof query> | null = null;
    let firstDone: () => void = () => {};
    const firstResult = new Promise<void>((resolve) => {
      firstDone = resolve;
    });
    async function* input() {
      yield user("Write a.txt");
      await firstResult;
      await q?.setPermissionMode("acceptEdits");
      yield user("Try again");
    }
    q = query({ prompt: input(), options: h.options() });
    const results: SDKResultMessage[] = [];
    for await (const message of q) {
      if (message.type === "result") {
        results.push(message);
        firstDone();
      }
    }
    expect(results.map((r) => r.subtype)).toEqual(["success", "success"]);
    expect(results[0]?.permission_denials).toHaveLength(1);
    expect(results[1]?.permission_denials).toHaveLength(0);
    expect(results[0]?.session_id).toBe(results[1]?.session_id);
    expect(await readFile(path.join(h.project, "a.txt"), "utf8")).toBe("a");
    expect(await engineProcesses()).toEqual([]);
  });

  it("two queries at once keep their own environment, folder and permissions", async () => {
    h = await startHarness({
      script: {
        lanes: {
          alpha: {
            match: { lastUser: "alpha" },
            replies: [toolCall("Bash", { command: "echo $WHO > who.txt" }), text("alpha done")],
          },
          beta: {
            match: { lastUser: "beta" },
            replies: [toolCall("Bash", { command: "echo $WHO > who.txt" }), text("beta done")],
          },
        },
      },
    });
    const a = path.join(h.project, "a");
    const b = path.join(h.project, "b");
    await mkdir(a);
    await mkdir(b);
    const [ra, rb] = await Promise.all([
      collect(
        query({
          prompt: "alpha",
          options: h.options({ ...allowShell, cwd: a, env: { ...h.env, WHO: "alpha" } }),
        }),
      ),
      collect(
        query({
          prompt: "beta",
          options: h.options({ allowedTools: ["Bash"], cwd: b, env: { ...h.env, WHO: "beta" } }),
        }),
      ),
    ]);
    expect(ra.result).toMatchObject({ subtype: "success", result: "alpha done" });
    expect(rb.result).toMatchObject({ subtype: "success", result: "beta done" });
    expect((await readFile(path.join(a, "who.txt"), "utf8")).trim()).toBe("alpha");
    // The second query is in the default mode: its redirect is an edit nobody allowed.
    expect(await exists(path.join(b, "who.txt"))).toBe(false);
    expect(rb.result?.permission_denials).toHaveLength(1);
  });
});

describe("project code", () => {
  async function projectWithHook(harness: Harness): Promise<void> {
    await mkdir(path.join(harness.project, ".dawg"), { recursive: true });
    await writeFile(
      path.join(harness.project, ".dawg", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: 'touch "$CLAUDE_PROJECT_DIR/prompted"' }] },
          ],
        },
      }),
    );
  }

  it("does not run unapproved, and runs once dawg.approveProjectCode approves it", async () => {
    h = await startHarness({ script: [text("One."), text("Two.")] });
    await projectWithHook(h);
    const skipped = await collect(query({ prompt: "hi", options: h.options() }));
    expect(skipped.result?.subtype).toBe("success");
    expect(await exists(path.join(h.project, "prompted"))).toBe(false);
    expect(h.stderr()).toContain("approveProjectCode");

    const approved = await collect(
      query({ prompt: "hi", options: h.options({ dawg: { approveProjectCode: true } }) }),
    );
    expect(approved.result?.subtype).toBe("success");
    expect(await exists(path.join(h.project, "prompted"))).toBe(true);
    expect(h.stderr()).toContain("Approved 1 item of project code");
  });
});

describe("the caller's process", () => {
  it("is left alone: nothing written to its output, no signal handlers, no exit", async () => {
    h = await startHarness({ script: [toolCall("Read", { file_path: "nope.txt" }), text("Hi.")] });
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s));
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(process.stderr, "write");
    const exit = vi.spyOn(process, "exit");
    try {
      const { result } = await collect(
        query({ prompt: "Hi", options: h.options({ stderr: undefined }) }),
      );
      expect(result?.subtype).toBe("success");
      const failed = await collect(
        query({
          prompt: "Hi",
          options: h.options({ stderr: undefined, dawg: { endpoint: "http://127.0.0.1:9/v1" } }),
        }),
      );
      expect(failed.error).toBeInstanceOf(Error);
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
      exit.mockRestore();
    }
    expect(["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s))).toEqual(signals);
  });
});

describe("dawg's keys", () => {
  it("reach the engine but not the commands it runs, nor its environment as it started", async () => {
    // The engine's environment as the kernel holds it: /proc on Linux, `ps -E` on macOS.
    const show =
      'echo "own=$DAWG_API_KEY"; ' +
      "if [ -r /proc/$PPID/environ ]; then tr '\\0' '\\n' < /proc/$PPID/environ; " +
      "else ps -E -ww -o command= -p $PPID; fi " +
      "| tr ' ' '\\n' | grep -c -E 'DAWG_(SEARCH_)?API_KEY' || true";
    h = await startHarness({
      mock: { apiKey: "endpoint-key-for-the-test" },
      script: [toolCall("Bash", { command: show }), text("Done.")],
    });
    const env = {
      ...h.env,
      DAWG_API_KEY: "endpoint-key-for-the-test",
      DAWG_SEARCH_API_KEY: "search-key-for-the-test",
    };
    const { messages, result } = await collect(
      query({ prompt: "Show", options: h.options({ env, allowedTools: ["Bash"] }) }),
    );
    // The mock refuses requests without the key: the turn ran, so the engine had it.
    expect(result?.subtype).toBe("success");
    const shown = messages
      .filter((m): m is SDKUserMessage => m.type === "user")
      .flatMap((m) => (Array.isArray(m.message.content) ? m.message.content : []))
      .flatMap((b) => (b.type === "tool_result" ? b.content : []))
      .map((c) => (c.type === "text" ? c.text : ""))
      .join("");
    expect(shown.trim().split("\n")).toEqual(["own=", "0"]);
  });
});
