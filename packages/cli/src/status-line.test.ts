/**
 * The status line in the terminal: padding, fitting to the width, colour kept or taken out; and
 * which runs start the command (an interactive session does, a `-p` run never does).
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import type { StatusLine } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";
import { cleanLine, fitLine, redrawStatusRows, statusLineRows, stripAnsi } from "./status-line.ts";

const line = (lines: string[], extra: Partial<StatusLine> = {}): StatusLine => ({
  command: "line.sh",
  source: { path: "/h/.dawg/settings.json", origin: "dawg", scope: "user" },
  padding: 0,
  lines,
  problem: null,
  needsApproval: false,
  updatedAt: 1,
  ...extra,
});

const green = (text: string) => `\u001b[32m${text}\u001b[0m`;

describe("the status line in the terminal", () => {
  it("keeps colour where the terminal shows it, and takes it out where not", () => {
    expect(statusLineRows(line([green("main")]), { columns: 80, colour: true })).toEqual([
      `${green("main")}\u001b[0m`,
    ]);
    expect(statusLineRows(line([green("main")]), { columns: 80, colour: false })).toEqual(["main"]);
  });

  it("draws every line, padded, each cut to the width with an ellipsis", () => {
    const rows = statusLineRows(line(["a".repeat(50), "short"], { padding: 2 }), {
      columns: 30,
      colour: false,
    });
    // 30 columns, less 4 of margin and twice the padding.
    expect(rows).toEqual([`  ${"a".repeat(21)}…`, "  short"]);
  });

  it("cuts by what shows, not by escape sequences, and closes a colour left open", () => {
    const fitted = fitLine(`\u001b[31m${"x".repeat(20)}`, 10);
    expect(stripAnsi(fitted)).toBe(`${"x".repeat(9)}…`);
    expect(fitted.startsWith("\u001b[31m")).toBe(true);
    expect(fitted.endsWith("\u001b[0m…")).toBe(true);
    const link = "\u001b]8;;https://example.com\u0007site\u001b]8;;\u0007";
    expect(fitLine(link, 10)).toBe(link);
  });

  it("says why it is blank when it waits or failed, and shows nothing otherwise", () => {
    expect(statusLineRows(null, { columns: 80, colour: false })).toEqual([]);
    expect(statusLineRows(line([]), { columns: 80, colour: false })).toEqual([]);
    expect(
      statusLineRows(line([], { problem: "The status line command exited with code 1." }), {
        columns: 80,
        colour: false,
      }),
    ).toEqual(["(status line: The status line command exited with code 1.)"]);
  });
});

describe("what reaches the terminal", () => {
  const ESC = "\u001b";
  const ST = `${ESC}\\`;

  it("keeps colours and web links, and drops every other escape sequence and control", () => {
    const cases: [string, string][] = [
      [`${ESC}]52;c;cm0gLXJmIH4K${ST}ok`, "ok"], // a clipboard write
      [`${ESC}]0;title\u0007ok`, "ok"], // a window title
      [`${ESC}[2J${ESC}[Hok`, "ok"], // clear the screen, cursor home
      [`${ESC}[5Aok`, "ok"], // cursor up
      [`${ESC}[6nok`, "ok"], // a query the terminal answers on standard input
      [`${ESC}cok`, "ok"], // a full reset
      [`${ESC}P+q544e${ST}ok`, "ok"], // DCS
      [`${ESC}7${ESC}8ok`, "ok"], // save and restore the cursor
      ["abc\b\b\bXYZ\u0007", "abcXYZ"], // backspaces and a bell
      ["\u009b2Jok\u0085", "ok"], // C1 CSI, and a C1 control
      [`${ESC}]8;;file:///etc/passwd${ST}x${ESC}]8;;${ST}`, "x"], // a link that is not web
      [`ok${ESC}]2;never ended`, "ok"],
      ["a\tb", "a b"],
    ];
    for (const [line, shown] of cases) {
      expect(cleanLine(line, true)).toBe(shown);
      expect(cleanLine(line, false)).toBe(shown);
    }
    const green = `${ESC}[32mmain${ESC}[0m`;
    expect(cleanLine(green, true)).toBe(green);
    expect(cleanLine(green, false)).toBe("main");
    const link = `${ESC}]8;;https://example.com/a${ST}site${ESC}]8;;${ST}`;
    expect(cleanLine(link, true)).toBe(link);
    expect(cleanLine(link, false)).toBe("site");
    // BEL-ended links come out ended by ST.
    expect(cleanLine(`${ESC}]8;;https://x.dev\u0007a${ESC}]8;;\u0007`, true)).toBe(
      `${ESC}]8;;https://x.dev${ST}a${ESC}]8;;${ST}`,
    );
  });

  it("draws only clean rows, and closes a link it cuts", () => {
    const rows = statusLineRows(line([`${ESC}]0;pwned\u0007${ESC}[31mred${ESC}[2J`]), {
      columns: 80,
      colour: true,
    });
    expect(rows).toEqual([`${ESC}[31mred${ESC}[0m`]);
    const cut = fitLine(`${ESC}]8;;https://example.com${ST}${"x".repeat(20)}`, 10);
    expect(cut.endsWith(`${ESC}]8;;${ST}${ESC}[0m…`)).toBe(true);
  });
});

describe("a new status line at the prompt", () => {
  it("replaces the rows drawn before in place, so it is never printed twice", () => {
    expect(redrawStatusRows(2, ["one"])).toBe(
      "\r\u001b[2K\u001b[1A\u001b[2K\u001b[1A\u001b[2Kone\n",
    );
    expect(redrawStatusRows(0, [])).toBe("\r\u001b[2K");
  });
});

describe("which runs start the command", () => {
  let h: Harness | null = null;
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  /** A status line in ~/.dawg (no consent needed) that leaves a mark each time it runs. */
  async function markingStatusLine(harness: Harness): Promise<string> {
    const marker = path.join(harness.home, "ran.txt");
    const script = path.join(harness.dawgHome, "line.sh");
    await mkdir(harness.dawgHome, { recursive: true });
    await writeFile(script, `#!/bin/sh\necho ran >> '${marker}'\necho shown\n`, { mode: 0o755 });
    await writeFile(
      path.join(harness.dawgHome, "settings.json"),
      JSON.stringify({ statusLine: { type: "command", command: script } }),
    );
    return marker;
  }

  async function appears(file: string, timeoutMs = 10_000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (existsSync(file)) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return existsSync(file);
  }

  it("never runs it in a -p run, where nobody sees it", async () => {
    // A slow reply leaves the command more than enough time to have started.
    h = await startHarness({ script: [text("Done.", { pacing: { firstEventDelayMs: 1500 } })] });
    const marker = await markingStatusLine(h);
    const result = await h.run(["-p", "hello", "--endpoint", h.mock.baseUrl]);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toBe("Done.\n");
    expect(existsSync(marker)).toBe(false);
  });

  it("runs it in an interactive session", async () => {
    h = await startHarness({
      script: {
        replies: [text("Hello there.")],
        lanes: { title: { match: { hasTools: false }, replies: [text("A title")] } },
      },
    });
    const marker = await markingStatusLine(h);
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("hello\n");
    await child.waitForStdout("Hello there.");
    expect(await appears(marker)).toBe(true);
    stdin.end();
    expect((await child.exited).code).toBe(EXIT.ok);
  });

  it("runs it as soon as a settings file is saved, with the model server's time (round 9)", async () => {
    h = await startHarness({
      script: {
        replies: [text("Hello there.")],
        lanes: { title: { match: { hasTools: false }, replies: [text("A title")] } },
      },
    });
    const child = h.spawn(["--endpoint", h.mock.baseUrl]);
    const stdin = child.process.stdin;
    if (stdin === null) throw new Error("no stdin");
    stdin.write("hello\n");
    await child.waitForStdout("Hello there.");
    // Only now is a status line set; nothing else is typed.
    const seen = path.join(h.home, "seen.json");
    const script = path.join(h.dawgHome, "line.sh");
    await mkdir(h.dawgHome, { recursive: true });
    await writeFile(script, `#!/bin/sh\ncat > '${seen}'\necho shown\n`, { mode: 0o755 });
    await writeFile(
      path.join(h.dawgHome, "settings.json"),
      JSON.stringify({ statusLine: { type: "command", command: script } }),
    );
    expect(await appears(seen)).toBe(true);
    // The command has read all of its input once the file holds a whole line of JSON.
    let input: { cost: Record<string, number> } | null = null;
    for (let tries = 0; tries < 100 && input === null; tries += 1) {
      try {
        input = JSON.parse(await readFile(seen, "utf8")) as { cost: Record<string, number> };
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (input === null) throw new Error("the status line command read no JSON");
    expect(input.cost.total_api_duration_ms).toBeGreaterThan(0);
    expect(input).not.toHaveProperty("rate_limits");
    stdin.end();
    expect((await child.exited).code).toBe(EXIT.ok);
  });
});
