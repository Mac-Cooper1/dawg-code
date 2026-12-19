/**
 * Phase 6, milestone 18: all that a marked sandbox holds is found and stopped, whatever group,
 * session or parent it has, and nothing else is. Real processes in real sandboxes, on a Mac; on
 * Linux the sandbox ends what it started itself. Every search here stops only what works in the
 * test's own folder (`within`), whatever it finds; ./marks.order.test.ts shows first, with nothing
 * stopped, that it finds no other.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markRule, SCRIPT, STOP_WITHIN, sandboxMark, stopMarked } from "./marks.ts";

const run = promisify(execFile);
const onMac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

/** What the sandbox's own profile begins with: everything closed, and signals only among its own. */
const PROFILE =
  "(version 1)(deny default)(allow process-exec)(allow process-fork)(allow file-read*)(allow file-write*)(allow sysctl-read)(allow signal (target same-sandbox))";

let root: string;
const started: number[] = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-marks-")));
});
afterEach(async () => {
  for (const pid of started.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
  await rm(root, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until<T>(look: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const end = Date.now() + 25_000;
  for (;;) {
    const found = await look();
    if (found !== undefined) return found;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A child that leaves its parent, group, session and pipes behind, as a daemon does. */
const LEAVES =
  'use POSIX; fork and exit; setsid; fork and exit; close STDIN; close STDOUT; close STDERR; %ENV = (); open F, ">", "$ARGV[0].part"; print F $$; close F; rename "$ARGV[0].part", $ARGV[0]; sleep 60';

/** One of those, with `rule` in its sandbox, at work in the test's folder or one in it. */
async function leaves(name: string, rule: string, where = root): Promise<number> {
  const file = path.join(root, name);
  await run(
    "/usr/bin/sandbox-exec",
    ["-p", `${PROFILE}${rule}`, "/usr/bin/perl", "-e", LEAVES, file],
    { cwd: where },
  );
  const pid = await until(async () => {
    const text = await readFile(file, "utf8").catch(() => "");
    return text === "" ? undefined : Number(text);
  });
  started.push(pid);
  return pid;
}

describe("a sandbox's mark", () => {
  it("is one command's own, and opens nothing but a service that is not there", () => {
    const mark = sandboxMark("watch", "/data", "d-1", "aa");
    expect(mark).toBe(sandboxMark("watch", "/data", "d-1", "aa"));
    expect(mark).not.toBe(sandboxMark("watch", "/data", "d-1a", "a"));
    expect(markRule([mark])).toBe(`\n(allow mach-lookup (global-name "${mark}"))`);
    // Nothing else can be written into a profile this way.
    expect(() => markRule(['x"))(allow default)(allow mach-lookup (global-name "'])).toThrow();
  });

  it("with none to look for, nothing is left", async () => {
    expect(await stopMarked([], 0)).toMatchObject({ clear: true });
  });
});

describe.skipIf(!onMac)("on a Mac", () => {
  const one = sandboxMark("test", String(process.pid), "one");
  const two = sandboxMark("test", String(process.pid), "two");
  const all = sandboxMark("test", String(process.pid), "all");
  /** A search that stops nothing outside the test's folder. */
  const stop = (marks: string[], since: number | "now", within = root) =>
    stopMarked(marks, since, { within });

  it("stops nothing outside the tests' folder, and says whom it left", async () => {
    const mine = await leaves("mine", markRule([one]));
    await mkdir(path.join(root, "other"));
    const found = await stop([one], 0, path.join(root, "other"));
    expect(found).toMatchObject({ clear: false, refused: [mine] });
    expect(alive(mine)).toBe(true);
  });

  it("finds what left its group, session and parent, and stops nothing of another's", async () => {
    const mine = await leaves("mine", markRule([one, all]));
    const other = await leaves("other", markRule([two, all]));
    const plain = await leaves("plain", "");
    const free = spawn("/bin/sleep", ["60"], { stdio: "ignore", cwd: root });
    started.push(free.pid as number);
    expect(await stop([one], 0)).toMatchObject({ clear: true, refused: [] });
    await until(() => (alive(mine) ? undefined : true));
    for (const pid of [other, plain, free.pid as number]) expect(alive(pid)).toBe(true);
    // By the mark they share, as where what was written down cannot be read.
    expect(await stop([all], 0)).toMatchObject({ clear: true, refused: [] });
    await until(() => (alive(other) ? undefined : true));
    for (const pid of [plain, free.pid as number]) expect(alive(pid)).toBe(true);
  });

  it("asks only those begun after the command, unless the Mac was started again since", async () => {
    const before = await leaves("before", markRule([one]));
    const { clear, last } = await stop([two], "now");
    expect(clear).toBe(true);
    expect(last).toBeGreaterThan(0);
    const after = await leaves("after", markRule([one]));
    expect(await stop([one], last)).toMatchObject({ clear: true });
    await until(() => (alive(after) ? undefined : true));
    expect(alive(before)).toBe(true);
    // No process has a number that high: it is of another start of the Mac.
    expect(await stop([one], Number.MAX_SAFE_INTEGER)).toMatchObject({ clear: true });
    await until(() => (alive(before) ? undefined : true));
  });

  it("takes no other search's stand-in, so two at once both end", async () => {
    const mine = await leaves("mine", markRule([one]));
    const found = await Promise.all([stop([one], 0), stop([one], 0), stop([one], 0)]);
    expect(found.map(({ clear }) => clear)).toEqual([true, true, true]);
    await until(() => (alive(mine) ? undefined : true));
  });

  /**
   * One that forks, leaves its place to the child, and so on, for `seconds` at most, with `pause`
   * between. Its group, which every one of them is in, says whether it goes on.
   */
  async function hops(seconds: number, pause: string) {
    const file = path.join(root, "group");
    await run(
      "/usr/bin/sandbox-exec",
      [
        ...["-p", `${PROFILE}${markRule([one])}`, "/usr/bin/perl", "-e"],
        `use POSIX; my $end = time + ${seconds}; exit if fork; setsid; close STDOUT; close STDERR; open F, ">", "$ARGV[0].part"; print F $$; close F; rename "$ARGV[0].part", $ARGV[0]; while (time < $end) { my $p = fork; next unless defined $p; POSIX::_exit(0) if $p; ${pause} }`,
        file,
      ],
      { cwd: root },
    );
    const group = Number(
      await until(async () => (await readFile(file, "utf8").catch(() => "")) || undefined),
    );
    return async () => {
      // Between two of them, the group may be asked as the one is gone: so more than once.
      for (let i = 0; i < 20; i += 1) {
        if (alive(-group)) return true;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return false;
    };
  }

  it("finds one that starts itself anew now and then", async () => {
    const goesOn = await hops(60, "select undef, undef, undef, 0.25");
    expect(await goesOn()).toBe(true);
    await until(async () => ((await stop([one], 0)).clear ? true : undefined));
    expect(await goesOn()).toBe(false);
  });

  it("is never certain while one starts itself anew too fast to be asked", async () => {
    const goesOn = await hops(6, "");
    expect(await goesOn()).toBe(true);
    for (let i = 0; i < 4; i += 1) {
      const { clear } = await stop([one], 0);
      // Caught by chance it is gone for good. While it goes on, the answer is never that it is.
      const on = await goesOn();
      expect(clear && on).toBe(false);
      if (!on) break;
    }
    await until(async () => ((await goesOn()) ? undefined : true));
    await until(async () => ((await stop([one], 0)).clear ? true : undefined));
  }, 90_000);

  it("is never certain with no one to show that it can tell", async () => {
    // As on a Mac that answers otherwise: the marks are not in the stand-in's sandbox.
    const script = SCRIPT.replace("const marks = given.slice(1);", `const marks = ["${two}"];`);
    const mine = await leaves("mine", markRule([two]));
    expect(await stopMarked([one], 0, { script, within: root })).toMatchObject({ clear: false });
    expect(alive(mine)).toBe(true);
  });

  it("ends itself when the system's program hangs", async () => {
    const began = Date.now();
    const script = `function run() { delay(60); }`;
    expect(await stopMarked([one], 0, { script, within: root })).toMatchObject({ clear: false });
    // By its own limit (8 s), not because nobody waited any longer (10 s).
    expect(Date.now() - began).toBeGreaterThan(7_000);
    const { stdout } = await run("/bin/ps", ["-A", "-o", "command="]);
    expect(stdout).not.toContain(script);
  });

  it("is looked for by a helper when whoever started it ends in the middle", async () => {
    const script = path.join(root, "starts.ts");
    const marks = new URL("./marks.ts", import.meta.url).pathname;
    await writeFile(
      script,
      `import { holdMark } from ${JSON.stringify(marks)};
holdMark(${JSON.stringify(one)}, 0);
process.exit(0);
`,
    );
    const mine = await leaves("mine", markRule([one]));
    const other = await leaves("other", markRule([two]));
    const env = { ...process.env, [STOP_WITHIN]: root };
    await run(process.execPath, ["--no-warnings", script], { env });
    await until(() => (alive(mine) ? undefined : true));
    expect(alive(other)).toBe(true);
    expect(await readdir(root)).toContain("mine");
  });
});
