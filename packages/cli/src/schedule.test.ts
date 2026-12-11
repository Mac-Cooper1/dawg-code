/**
 * Round 6 in the terminal: a turn the engine starts by itself (here, a monitor's lines) is
 * followed and labelled, `/tasks` lists what runs, Ctrl+C at the prompt cancels a self-paced
 * loop's next run instead of quitting, and a `dawg -p` run cannot schedule anything.
 *
 * Review: a reply never answers a question it was not typed for. Through a pipe, a turn the
 * engine started takes no answer from input; at a terminal, only what is typed after a question
 * answers it, and nothing starts by itself while the prompt line has text. The terminal cases
 * run `main` in this process with a pretend terminal, on the harness's temporary HOME.
 */
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness, until } from "./__fixtures__/harness.ts";
import { closeTerminals, terminal } from "./__fixtures__/terminal.ts";
import { EXIT } from "./exit-codes.ts";
import { permissionAnswer, permissionQuestion } from "./interactive.ts";
import { permissionLines, visiblePrompt } from "./render.ts";

let h: Harness | null = null;
afterEach(async () => {
  await closeTerminals();
  await h?.close();
  h = null;
});

/** Interactive sessions name themselves after the first turn; titles get their own lane. */
function withTitles(replies: ScriptReply[]) {
  return {
    replies,
    lanes: { title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] } },
  };
}

/**
 * A log the monitor follows with `tail -n +1 -f`: the test writes its lines once the turn that
 * started the monitor is over. (A timer in the command raced that turn on a slow machine, and the
 * lines arrived inside it instead of starting a turn of their own.)
 */
function watchedLog(harness: Harness, name: string) {
  const file = path.join(harness.project, name);
  writeFileSync(file, "");
  return { write: (lines: string) => appendFileSync(file, lines) };
}

describe("scheduling in interactive dawg", () => {
  it("follows a monitor's turn, labelled, and /tasks lists the monitor", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Monitor", { description: "build log", command: "tail -n +1 -f build.log" }),
        text("Watching the build."),
        text("The build failed with error x."),
      ]),
    });
    const log = watchedLog(h, "build.log");
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("watch the build\n");
    // tail only reads: no permission prompt in the default mode.
    await child.waitForStdout("Watching the build.");
    log.write("error: x\n");
    await child.waitForStdout("The build failed with error x.");
    stdin.write("/tasks\n");
    await child.waitForStdout("Cancel or stop one with /tasks cancel");
    stdin.end();
    const result = await child.exited;
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain("* Monitor build log: tail -n +1 -f build.log: done");
    expect(result.stdout).toMatch(/\(monitor bash-1, build log: 1 new line\)\nThe build failed/);
    expect(result.stdout).toMatch(/`bash-1` monitor, stops at \d\d:\d\d( on \d+ \w+)?: build log/);
    expect(result.stdout).toContain("only while dawg is open");
  });

  it("Ctrl+C at the prompt cancels a self-paced loop's next run, and a second one quits", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("ScheduleWakeup", { delaySeconds: 600, reason: "CI is running" }),
        text("CI is running; I will look again in ten minutes."),
      ]),
    });
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("/loop check whether CI passed\n");
    await child.waitForStdout("I will look again in ten minutes.");
    stdin.write("/tasks\n");
    await child.waitForStdout(/self-paced loop, in 10 minutes \(self-paced\) \(CI is running\)/);
    // Back at the prompt: the first Ctrl+C cancels the wakeup.
    await new Promise((r) => setTimeout(r, 300));
    child.process.kill("SIGINT");
    await until(
      () => child.stderr().includes("Pending wakeup cancelled: the self-paced loop"),
      "the cancel notice",
    );
    expect(child.process.exitCode).toBeNull();
    stdin.write("/tasks\n");
    await child.waitForStdout("None.");
    // Nothing waits now: the next one quits.
    await new Promise((r) => setTimeout(r, 300));
    child.process.kill("SIGINT");
    const result = await child.exited;
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toMatch(/Self-paced loop [0-9a-f]{8} started/);
  });
});

describe("a reply never answers a question it was not typed for (review)", () => {
  it("through a pipe, a monitor's turn takes no answer from input; the line goes on as a prompt", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Monitor", { description: "app log", command: "tail -n +1 -f app.log" }),
        text("Watching the log. Shall I also tidy the build folder? (yes/no)"),
        // The monitor's turn: the model reacts slowly, then asks to run something.
        toolCall(
          "Bash",
          { command: "touch APPROVED_WITHOUT_BEING_ASKED", description: "react" },
          { pacing: { firstEventDelayMs: 1500 } },
        ),
        text("Reacted to the monitor."),
        text("Tidying the build folder, then."),
      ]),
    });
    const log = watchedLog(h, "app.log");
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("watch the log\n");
    await child.waitForStdout("Shall I also tidy");
    log.write("error: disk full\n");
    await child.waitForStdout("(monitor bash-1");
    // The person answers the model's question, before the monitor's turn asks anything.
    stdin.write("yes\n");
    await child.waitForStdout("Reacted to the monitor.", 20_000);
    expect(existsSync(path.join(h.project, "APPROVED_WITHOUT_BEING_ASKED"))).toBe(false);
    expect(child.stdout()).toMatch(
      /\(Bash denied: no one can answer it here: a scheduled prompt or a monitor started this turn/,
    );
    // The line reaches the model as the person's next message, as they meant it.
    await child.waitForStdout("Tidying the build folder, then.");
    const last = JSON.stringify(h.mock.chatRequests.at(-1)?.body);
    expect(last).toContain('"content":"yes"');
    stdin.end();
    expect((await child.exited).code).toBe(EXIT.ok);
  });

  it("at a terminal, a line typed before the question is not taken as its answer", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall(
          "Bash",
          { command: "touch TYPED_AHEAD", description: "make a file" },
          { pacing: { firstEventDelayMs: 1500 } },
        ),
        text("Not done."),
      ]),
    });
    const t = terminal(h);
    await t.waitFor("Type /help");
    t.type("make the file\r");
    // While the model thinks, the person types ahead.
    await new Promise((r) => setTimeout(r, 300));
    t.type("y\r");
    await t.waitFor("Allow?");
    await t.waitFor("(a line typed before this question was not taken as the answer)");
    expect(existsSync(path.join(h.project, "TYPED_AHEAD"))).toBe(false);
    t.type("n\r");
    await t.waitFor("Not done.");
    expect(existsSync(path.join(h.project, "TYPED_AHEAD"))).toBe(false);
    t.end();
    expect(await t.exited).toBe(EXIT.ok);
  });

  it("at a terminal, nothing starts by itself while the prompt line has text", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Monitor", { description: "app log", command: "tail -n +1 -f app.log" }),
        text("Watching."),
        text("Saw the error."),
      ]),
    });
    const log = watchedLog(h, "app.log");
    const t = terminal(h);
    await t.waitFor("Type /help");
    t.type("watch the log\r");
    await t.waitFor("Watching.");
    // Half a message typed: the monitor's line waits.
    t.type("tidy the bu");
    // Wait for it on the prompt line: the turn is over and the hold is on. (Its echo alone can
    // show while the turn still runs, and a line written then goes into that turn.)
    await t.waitFor("> tidy the bu");
    log.write("error: disk full\n");
    await new Promise((r) => setTimeout(r, 4000));
    expect(t.plain()).not.toContain("(monitor bash-1");
    // Cleared (Ctrl+U): the monitor's turn goes ahead.
    t.type("\u0015");
    await t.waitFor("(monitor bash-1");
    await t.waitFor("Saw the error.");
    t.end();
    expect(await t.exited).toBe(EXIT.ok);
  }, 30_000);
});

describe("dawg -p", () => {
  it("cannot schedule: the model is told why, and the run ends", async () => {
    h = await startHarness({
      script: [
        toolCall("CronCreate", { cron: "*/5 * * * *", prompt: "poll the deploy" }),
        text("I cannot schedule from a one-off run."),
      ],
    });
    const result = await h.run([
      "-p",
      "poll the deploy every five minutes",
      "--endpoint",
      h.mock.baseUrl,
    ]);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toBe("I cannot schedule from a one-off run.\n");
    expect(JSON.stringify(h.mock.chatRequests[1]?.body)).toContain("dawg -p run");
  });
});

// Review (round 8): a durable CronCreate asks, and its prompt shows what it will send later.
describe("the permission prompt for a durable scheduled prompt", () => {
  it("shows the schedule and the whole prompt, hidden characters made visible", () => {
    const prompt = `Refresh the cert\u001b[2J now\r\nthen ${"y".repeat(300)}\u202e done`;
    const lines = permissionLines(
      {
        requestId: "r1",
        toolCallId: "c1",
        toolName: "CronCreate",
        input: { cron: "0 * * * *", prompt, durable: true },
        title: "Keep a scheduled prompt for this folder",
        reason:
          "No rule allows CronCreate. It runs by itself, with no one asked first, in later sessions of this folder.",
        suggestions: [],
        onceOnly: true,
      },
      "/p",
    );
    expect(lines).toEqual([
      "Permission needed: Keep a scheduled prompt for this folder",
      "  CronCreate, schedule 0 * * * * (repeats)",
      "  Prompt it will send:",
      "    Refresh the cert\\u{1b}[2J now",
      `    then ${"y".repeat(300)}\\u{202e} done`,
      "  No rule allows CronCreate. It runs by itself, with no one asked first, in later sessions of this folder.",
    ]);
    for (const line of lines) {
      for (const hidden of ["\u001b", "\u202e", "\r"]) expect(line).not.toContain(hidden);
    }
  });

  // Re-check (round 8): characters that take no space or look like nothing are written out too.
  it("writes out zero-width, separator, filler and tag characters", () => {
    const codes = [
      0x200b, 0x2028, 0x2029, 0x2060, 0xfeff, 0xad, 0x34f, 0x180e, 0xfe0f, 0x115f, 0x3164, 0xffa0,
      0xe0041,
    ];
    const text = codes.map((code) => `a${String.fromCodePoint(code)}`).join("");
    expect(visiblePrompt(text)).toBe(codes.map((code) => `a\\u{${code.toString(16)}}`).join(""));
    expect(visiblePrompt("tab\tand ascii stay")).toBe("tab\tand ascii stay");
  });

  // Re-check (round 8): the ask is what tells the person a durable task exists.
  it("offers allow once and deny only, and does not take a as an answer", () => {
    const request = {
      requestId: "r1",
      toolCallId: "c1",
      toolName: "CronCreate",
      input: { cron: "0 * * * *", prompt: "check", durable: true },
      title: "Keep a scheduled prompt for this folder",
      reason: "",
      suggestions: [],
      onceOnly: true,
    };
    expect(permissionQuestion(request)).toBe("Allow? y = once, n = deny (n <reason> to say why): ");
    expect(permissionAnswer("a", request)).toBeNull();
    expect(permissionAnswer("always", request)).toBeNull();
    expect(permissionAnswer("y", request)).toEqual({ behavior: "allow", scope: "once" });
    const usual = { ...request, onceOnly: undefined, suggestions: ["CronCreate"] };
    expect(permissionAnswer("a", usual)).toEqual({ behavior: "allow", scope: "always" });
  });
});
