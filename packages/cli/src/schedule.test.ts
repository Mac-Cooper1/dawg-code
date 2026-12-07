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
import { existsSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { main } from "./cli.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

let h: Harness | null = null;
afterEach(async () => {
  vi.unstubAllEnvs();
  await h?.close();
  h = null;
});

/** `main` in this process with a pretend terminal: type into it, read what it shows. */
function terminal(harness: Harness) {
  // Everything that reads the environment sees the harness's temporary folders.
  for (const [name, value] of Object.entries(harness.env)) vi.stubEnv(name, value);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
  let shown = "";
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    shown += chunk;
  });
  let errors = "";
  const stderr = new PassThrough();
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    errors += chunk;
  });
  const io: Io = {
    stdin,
    stdout,
    stderr,
    env: { ...harness.env },
    cwd: harness.project,
    onSignal: () => () => {},
    exitNow: (code: number): never => {
      throw new Error(`exitNow(${code})`);
    },
  };
  const exited = main(["--endpoint", harness.mock.baseUrl], io);
  const plain = () => stripVTControlCharacters(shown + errors);
  return {
    exited,
    /** What the terminal shows (and the error stream), escape sequences left out. */
    plain,
    type: (keys: string) => stdin.write(keys),
    end: () => stdin.end(),
    waitFor: (pattern: string | RegExp, what = String(pattern)) =>
      until(
        () => (typeof pattern === "string" ? plain().includes(pattern) : pattern.test(plain())),
        what,
        20_000,
      ),
  };
}

/** Interactive sessions name themselves after the first turn; titles get their own lane. */
function withTitles(replies: ScriptReply[]) {
  return {
    replies,
    lanes: { title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] } },
  };
}

async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("scheduling in interactive dawg", () => {
  it("follows a monitor's turn, labelled, and /tasks lists the monitor", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Monitor", {
          description: "build log",
          command: "sleep 0.5; printf 'error: x\\n'; sleep 30",
        }),
        text("Watching the build."),
        text("The build failed with error x."),
      ]),
    });
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("watch the build\n");
    // sleep and printf only read: no permission prompt in the default mode.
    await child.waitForStdout("Watching the build.");
    await child.waitForStdout("The build failed with error x.");
    stdin.write("/tasks\n");
    await child.waitForStdout("Cancel or stop one with /tasks cancel");
    stdin.end();
    const result = await child.exited;
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain(
      "* Monitor build log: sleep 0.5; printf 'error: x\\n'; sleep 30: done",
    );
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
      () => child.stderr().includes("Cancelled the self-paced loop"),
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
        toolCall("Monitor", {
          description: "app log",
          command: "sleep 1; echo 'error: disk full'; sleep 30",
        }),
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
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("watch the log\n");
    await child.waitForStdout("Shall I also tidy");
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
        toolCall("Monitor", {
          description: "app log",
          command: "sleep 0.5; echo 'error: disk full'; sleep 30",
        }),
        text("Watching."),
        text("Saw the error."),
      ]),
    });
    const t = terminal(h);
    await t.waitFor("Type /help");
    t.type("watch the log\r");
    await t.waitFor("Watching.");
    // Half a message typed: the monitor's line waits.
    t.type("tidy the bu");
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
