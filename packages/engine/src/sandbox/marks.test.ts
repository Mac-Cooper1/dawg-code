/**
 * Phase 6, milestone 18: all that a marked sandbox holds is found and stopped, whatever group,
 * session or parent it has, and nothing else is. Real processes in real sandboxes, on a Mac; on
 * Linux the sandbox ends what it started itself.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markRule, sandboxMark, stopMarked } from "./marks.ts";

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

async function leaves(name: string, rule: string): Promise<number> {
  const file = path.join(root, name);
  await run("/usr/bin/sandbox-exec", [
    "-p",
    `${PROFILE}${rule}`,
    "/usr/bin/perl",
    "-e",
    LEAVES,
    file,
  ]);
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
    expect(await stopMarked([])).toBe(true);
  });
});

describe.skipIf(!onMac)("on a Mac", () => {
  const one = sandboxMark("test", String(process.pid), "one");
  const two = sandboxMark("test", String(process.pid), "two");
  const all = sandboxMark("test", String(process.pid), "all");

  it("finds what left its group, session and parent, and stops nothing of another's", async () => {
    const mine = await leaves("mine", markRule([one, all]));
    const other = await leaves("other", markRule([two, all]));
    const plain = await leaves("plain", "");
    const free = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    started.push(free.pid as number);
    expect(await stopMarked([one])).toBe(true);
    await until(() => (alive(mine) ? undefined : true));
    for (const pid of [other, plain, free.pid as number]) expect(alive(pid)).toBe(true);
    // By the mark they share, as at the next launch.
    expect(await stopMarked([all])).toBe(true);
    await until(() => (alive(other) ? undefined : true));
    for (const pid of [plain, free.pid as number]) expect(alive(pid)).toBe(true);
  });

  it("finds one that keeps starting itself anew", async () => {
    // Each lives a moment, writes that it did, and leaves another.
    const hops =
      'use POSIX; exit if fork; setsid; close STDOUT; close STDERR; my $i = 0; my $end = time + 30; while (time < $end) { my $p = fork; exit if $p; $i += 1; open F, ">", "$ARGV[0]/hop"; print F $i; close F; select undef, undef, undef, 0.005 }';
    await run("/usr/bin/sandbox-exec", [
      ...["-p", `${PROFILE}${markRule([one])}`],
      ...["/usr/bin/perl", "-e", hops, root],
    ]);
    const hop = async () => Number(await readFile(path.join(root, "hop"), "utf8").catch(() => "0"));
    await until(async () => ((await hop()) > 5 ? true : undefined));
    // It may outrun one search on a busy Mac, which then says so: certain means gone.
    await until(async () => ((await stopMarked([one])) ? true : undefined));
    const last = await hop();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await hop()).toBe(last);
  });

  it("is looked for by a helper when whoever started it ends in the middle", async () => {
    const script = path.join(root, "starts.ts");
    const marks = new URL("./marks.ts", import.meta.url).pathname;
    await writeFile(
      script,
      `import { holdMark } from ${JSON.stringify(marks)};
holdMark(${JSON.stringify(one)});
process.exit(0);
`,
    );
    const mine = await leaves("mine", markRule([one]));
    const other = await leaves("other", markRule([two]));
    await run(process.execPath, ["--no-warnings", script]);
    await until(() => (alive(mine) ? undefined : true));
    expect(alive(other)).toBe(true);
    expect(await readdir(root)).toContain("mine");
  });
});
