/**
 * Phase 6, milestone 18 (review): the search for what a command left running never takes a process
 * that puts on a sandbox of its own meanwhile, as many an app does when it starts; and never says
 * that nothing is left while something is. The searches here are the real script with its kill taken
 * out: they only note whom they would stop, so this is safe to run on anyone's Mac, whatever it
 * finds. The tests that stop something are in ./marks.test.ts.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markRule, SCRIPT, sandboxMark, stopMarked } from "./marks.ts";

const onMac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const MARK = sandboxMark("order", String(process.pid));
/** A program's own sandbox: everything closed but what it needs. */
const PROFILE = "(version 1)(deny default)(allow process*)(allow file-read*)(allow sysctl-read)";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-order-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** `text` with `from` changed, which must be there once. */
function changed(text: string, from: string, to: string): string {
  expect(text.split(from)).toHaveLength(2);
  return text.replace(from, () => to);
}

/** The script that stops nobody: whom it would have, it gives as refused. */
const NOTES = () => {
  const script = changed(SCRIPT, "$.kill(pid, 9);", "refused.add(pid);");
  // The one that stands for the marked ones is the search's own.
  expect(script.match(/\bkill\(/g)).toEqual(["kill("]);
  expect(script).toContain('if (ask(stand, stands) === "marked") $.kill(stand, 9);');
  return script;
};

/** The same, asking in the order that is wrong: the mark first, and once. */
const wrongWay = (script: string) =>
  changed(
    changed(
      script,
      '"other" : ask(pid, number);',
      '"other" : marks.some((mark) => allows(pid, mark)) && refuses(pid) ? "marked" : "other";',
    ),
    "if (!marked(pid) || !same(pid, number)) continue;",
    "",
  );

/** A program with no sandbox until `go` is there, which then puts one on and works on. */
function program(go: string) {
  const child = spawn(
    "/bin/sh",
    [
      "-c",
      'while [ ! -e "$1" ]; do sleep 0.01; done; exec /usr/bin/sandbox-exec -p "$2" /bin/sleep 30',
      ...["sh", go, PROFILE],
    ],
    { stdio: "ignore", cwd: root },
  );
  return { pid: child.pid as number, end: () => child.kill("SIGKILL") };
}

/** The script, with `pid` putting its sandbox on between its first and its second answer. */
const betweenAnswers = (script: string, pid: number, go: string) =>
  changed(
    script,
    "const allows = (pid, name) =>",
    `let answers = 0;
  const allows = (pid, name) => {
    const answer = plainly(pid, name);
    if (pid !== ${pid} || (answers += 1) !== 1) return answer;
    $.NSFileManager.defaultManager.createFileAtPathContentsAttributes(${JSON.stringify(go)}, $(), $());
    const until = Date.now() + 5000;
    while (plainly(pid, "dawg-code.mark.nobody") && Date.now() < until) delay(0.01);
    return answer;
  };
  const plainly = (pid, name) =>`,
  );

describe.skipIf(!onMac)("a process that puts a sandbox on while it is asked", () => {
  it("is never taken for the command's, whenever it does", async () => {
    const go = path.join(root, "go");
    const other = program(go);
    try {
      const script = betweenAnswers(NOTES(), other.pid, go);
      const found = await stopMarked([MARK], 0, { script, within: "" });
      expect(existsSync(go), "it was asked, and put its sandbox on then").toBe(true);
      expect(found).toMatchObject({ clear: true, refused: [] });
    } finally {
      other.end();
    }
  });

  it("would be, were the mark asked for first: so the test before this one can tell", async () => {
    const go = path.join(root, "go");
    const other = program(go);
    try {
      const script = betweenAnswers(wrongWay(NOTES()), other.pid, go);
      const found = await stopMarked([MARK], 0, { script, within: "" });
      expect(found).toMatchObject({ clear: false, refused: [other.pid] });
    } finally {
      other.end();
    }
  });

  it("is never taken for it among many that start and stop, however slowly each is asked", async () => {
    const script = changed(
      changed(
        NOTES(),
        "const allows = (pid, name) =>",
        "const allows = (pid, name) => { $.usleep(200); return plainly(pid, name); };\n  const plainly = (pid, name) =>",
      ),
      'ObjC.bindFunction("getuid"',
      'ObjC.bindFunction("usleep", ["int", ["unsigned int"]]);\n  ObjC.bindFunction("getuid"',
    );
    let stop = false;
    let made = 0;
    const running = new Set<Promise<void>>();
    const again = () => {
      if (stop) return;
      made += 1;
      const child = spawn("/usr/bin/sandbox-exec", ["-p", PROFILE, "/bin/sleep", "0.02"], {
        stdio: "ignore",
        cwd: root,
      });
      const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
      running.add(ended);
      void ended.then(() => {
        running.delete(ended);
        again();
      });
    };
    for (let i = 0; i < 12; i += 1) again();
    try {
      const before = made;
      for (let i = 0; i < 6; i += 1) {
        const { refused } = await stopMarked([MARK], 0, { script, within: "" });
        expect(refused).toEqual([]);
      }
      expect(made - before).toBeGreaterThan(50);
    } finally {
      stop = true;
      await Promise.all(running);
    }
  }, 120_000);
});

describe.skipIf(!onMac)("a process that has the pid of one known to be another's", () => {
  it("is found all the same, by its number", async () => {
    const marked = spawn(
      "/usr/bin/sandbox-exec",
      ["-p", `${PROFILE}${markRule([MARK])}`, "/bin/sleep", "30"],
      { stdio: "ignore", cwd: root },
    );
    const pid = marked.pid as number;
    try {
      // The first time it is asked for its number, it gives one of long ago, as if its pid were
      // then another process's, there before the command.
      const script = changed(
        NOTES(),
        "const numbersOf = (pids) => {",
        `let first = true;
  const numbersOf = (pids) => {
    const numbers = plainly(pids);
    const i = pids.indexOf(${pid});
    if (i < 0 || !first) return numbers;
    first = false;
    numbers[i] = 1;
    return numbers;
  };
  const plainly = (pids) => {`,
      );
      const { last } = await stopMarked([sandboxMark("before", String(pid))], "now", {
        script: NOTES(),
        within: "",
      });
      expect(last).toBeGreaterThan(1);
      const found = await stopMarked([MARK], 1, { script, within: "" });
      expect(found).toMatchObject({ clear: false, refused: [pid] });
    } finally {
      marked.kill("SIGKILL");
    }
  });
});

describe.skipIf(!onMac)("what starts itself anew all the time", () => {
  it("is never said to be gone while it goes on, though it can never be asked", async () => {
    // Nothing but fork and exit, for a few seconds: each is ending when it is asked, and has left
    // the next. Its group, which every one of them is in, says whether it goes on.
    const file = path.join(root, "group");
    const hops = `use POSIX; my $end = time + 9; exit if fork; setsid; open F, ">", "$ARGV[0].part"; print F $$; close F; rename "$ARGV[0].part", $ARGV[0]; while (time < $end) { my $p = fork; next unless defined $p; POSIX::_exit(0) if $p; }`;
    const profile = `(version 1)(deny default)(allow process*)(allow file*)(allow sysctl-read)${markRule([MARK])}`;
    spawn("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/perl", "-e", hops, file], {
      stdio: "ignore",
      cwd: root,
    });
    let group = 0;
    for (let i = 0; i < 1_000 && group === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      group = Number(await readFile(file, "utf8").catch(() => "0"));
    }
    expect(group).toBeGreaterThan(1);
    const goesOn = async () => {
      for (let i = 0; i < 20; i += 1) {
        try {
          process.kill(-group, 0);
          return true;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      return false;
    };
    const script = changed(SCRIPT, "$.kill(pid, 9);", "");
    expect(await goesOn()).toBe(true);
    let asked = 0;
    for (;;) {
      const { clear } = await stopMarked([MARK], 0, { script, within: "" });
      const on = await goesOn();
      expect(clear && on, "certain that nothing is left, while it goes on").toBe(false);
      if (!on) break;
      asked += 1;
    }
    expect(asked).toBeGreaterThan(0);
    expect(await stopMarked([MARK], 0, { script, within: "" })).toMatchObject({ clear: true });
  }, 90_000);
});
