/**
 * Finding everything a sandboxed command left running (Phase 6, milestone 18), so that a command kept
 * going for days never leaves a pile behind it.
 *
 * A process group and a walk down from the parent (../tools/exec/process.ts) miss a child that made
 * a session of its own and whose parent then ended: nothing in the process table leads back to it.
 * What such a child cannot leave is its **sandbox**. macOS gives it to every descendant, for life,
 * and refuses to change it. So the command's profile gets one rule more, which allows a made-up
 * service by a name of its own (its mark): no such service exists, so it opens nothing, and the
 * kernel says of any process whether its sandbox allows it. Those that do, and only those, are the
 * command and whatever it started.
 *
 * - **Why not the environment:** `ps` does not show that of macOS's own programs (`/bin/sh`, `sleep`,
 *   `perl`), and any program can change its own. **Why not following its children** while it runs:
 *   one that starts and leaves between two looks is never seen.
 * - **Asked through osascript,** which can call the C function the system has for it
 *   (`sandbox_check`) with nothing to build. It lists every process, asks, and stops those marked,
 *   until none is found three times over.
 * - **Never trusted blindly.** Beside it runs a process that carries the marks, which must be found
 *   each time, and it is itself not marked and must not be. If either is otherwise (a later macOS
 *   answers differently, osascript may not run here) nothing is stopped, and the answer is that it is
 *   not certain. Whoever asked then starts nothing more.
 * - **On Linux** the sandbox has processes of its own (`bwrap --unshare-pid --die-with-parent`): they
 *   end with it, and nothing is left to find.
 * - **If the engine ends in the middle,** what still carries a mark is stopped by a helper that
 *   outlives it. If it is killed outright, the next one asks at its start (../dawgs/triggers.ts).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

/** How long the helper looks, and how long it is waited for. */
const LOOK_MS = 4_000;
const WAIT_MS = 8_000;

/** A command's name for its sandbox: the same for the same parts, and no other's. */
export function sandboxMark(...parts: readonly string[]): string {
  const digest = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `dawg-code.mark.${digest.slice(0, 32)}`;
}

const MARK = /^dawg-code\.mark\.[0-9a-f]{32}$/;

/** The rule that marks a profile: last in it, and opening nothing. */
export function markRule(marks: readonly string[]): string {
  for (const mark of marks) if (!MARK.test(mark)) throw new Error("Not a sandbox's mark.");
  return `\n(allow mach-lookup ${marks.map((mark) => `(global-name "${mark}")`).join(" ")})`;
}

/**
 * The helper's script: its arguments are the process that stands for the marked ones, then the
 * marks. `sandbox_check(pid, operation, filter, ...)` takes the service's name as an extra argument,
 * which Intel Macs read from the fourth register and Apple silicon from the stack: so it is given in
 * both places, with what fills the registers between. 2 is a service by its name, and 0x40000000
 * keeps the question out of the sandbox's log, which is read for what commands were refused.
 */
const SCRIPT = `
function run(argv) {
  ObjC.import("Foundation");
  ObjC.bindFunction("sandbox_check", ["int", ["int", "char *", "int", "char *", "int", "int", "int", "int", "char *"]]);
  ObjC.bindFunction("proc_listallpids", ["int", ["void *", "int"]]);
  ObjC.bindFunction("kill", ["int", ["int", "int"]]);
  const stand = Number(argv[0]);
  const marks = argv.slice(1);
  const me = $.NSProcessInfo.processInfo.processIdentifier;
  const most = 50000;
  const allows = (pid, name) =>
    $.sandbox_check(pid, "mach-lookup", 2 | 0x40000000, name, 0, 0, 0, 0, name) === 0;
  // One with no sandbox, or a wider one, allows the second name as well.
  const marked = (pid) =>
    marks.some((mark) => allows(pid, mark)) && !allows(pid, marks[0] + ".not");
  const sees = () =>
    marks.every((mark) => allows(stand, mark)) && marked(stand) && !marked(me) && !marked(1);
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const all = () => {
    const room = $.NSMutableData.dataWithLength(4 * most);
    const count = $.proc_listallpids(room.mutableBytes, 4 * most);
    if (count <= 0 || count >= most) return [];
    const text = room.subdataWithRange($.NSMakeRange(0, 4 * count)).base64EncodedStringWithOptions(0).js;
    const bytes = [];
    let bits = 0;
    let held = 0;
    for (const letter of text) {
      const value = letters.indexOf(letter);
      if (value < 0) break;
      bits = (bits << 6) | value;
      held += 6;
      if (held >= 8) {
        held -= 8;
        bytes.push((bits >> held) & 255);
        bits &= (1 << held) - 1;
      }
    }
    const pids = [];
    for (let i = 0; i + 3 < bytes.length; i += 4) {
      pids.push(bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24));
    }
    return pids;
  };
  const end = Date.now() + ${LOOK_MS};
  try {
    while (!sees()) {
      if (Date.now() > end) return "unsure";
      delay(0.02);
    }
    let none = 0;
    // Those asked about since one was last found, which are not asked again until the whole look.
    const asked = new Set();
    while (none < 3) {
      if (Date.now() > end) return "left";
      const whole = asked.size === 0;
      const pids = all();
      if (!pids.includes(stand) || !sees()) return "unsure";
      let found = false;
      for (const pid of pids) {
        if (pid <= 1 || pid === stand || pid === me || asked.has(pid)) continue;
        asked.add(pid);
        if (!marked(pid)) continue;
        // At once: one that keeps starting itself anew has left another a moment later.
        $.kill(pid, 9);
        found = true;
      }
      if (found) {
        none = 0;
        continue;
      }
      asked.clear();
      if (!whole) continue;
      none += 1;
      delay(0.02);
    }
    return "none";
  } finally {
    $.kill(stand, 9);
  }
}
`;

/** Starts the one that stands for the marked ones, then asks; its sleep ends it whatever happens. */
const LINE = `/usr/bin/sandbox-exec -p "$1" /bin/sleep 20 </dev/null >/dev/null 2>&1 &
stand=$!
script=$2
shift 2
exec /usr/bin/osascript -l JavaScript -e "$script" "$stand" "$@"`;

/** What the stand-in may do: run, and nothing else. */
const STAND_IN =
  "(version 1)(deny default)(allow process-exec)(allow file-read*)(allow sysctl-read)";

function helper(marks: readonly string[], outlives: boolean) {
  return spawn("/bin/sh", ["-c", LINE, "sh", `${STAND_IN}${markRule(marks)}`, SCRIPT, ...marks], {
    cwd: "/",
    // Nothing of the engine's, and no home: the person's own settings and scripts change nothing.
    env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", CFFIXED_USER_HOME: "/var/empty" },
    stdio: outlives ? "ignore" : ["ignore", "pipe", "ignore"],
    detached: outlives,
  });
}

/** Marks of commands started here and not yet known to have left nothing. */
const held = new Set<string>();
let exitHookInstalled = false;

/** A command with this mark starts: should the engine end before it is stopped, a helper stops it. */
export function holdMark(mark: string): void {
  held.add(mark);
  if (exitHookInstalled || process.platform !== "darwin") return;
  exitHookInstalled = true;
  process.on("exit", () => {
    if (held.size === 0) return;
    try {
      helper([...held], true).unref();
    } catch {
      // The next start asks again.
    }
  });
}

/**
 * Stops every process whose sandbox has one of these marks. True once it is certain that none is
 * left; false when that cannot be said. Never throws.
 */
export async function stopMarked(marks: readonly string[]): Promise<boolean> {
  if (marks.length === 0) return true;
  if (process.platform !== "darwin") {
    for (const mark of marks) held.delete(mark);
    return true;
  }
  const answer = await new Promise<string>((resolve) => {
    let said = "";
    try {
      const child = helper(marks, false);
      const timer = setTimeout(() => child.kill("SIGKILL"), WAIT_MS);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (said.length < 100) said += chunk.toString("latin1");
      });
      child.once("error", () => resolve(""));
      child.once("close", () => {
        clearTimeout(timer);
        resolve(said.trim());
      });
    } catch {
      resolve("");
    }
  });
  if (answer !== "none") return false;
  for (const mark of marks) held.delete(mark);
  return true;
}
