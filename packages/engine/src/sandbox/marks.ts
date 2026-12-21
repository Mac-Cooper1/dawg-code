/**
 * Finding everything a sandboxed command left running (Phase 6, milestone 18), so that a command kept
 * going for days never leaves a pile behind it.
 *
 * A process group and a walk down from the parent (../tools/exec/process.ts) miss a child that made
 * a session of its own and whose parent then ended: nothing in the process table leads back to it.
 * What such a child cannot leave is its **sandbox**. macOS gives it to every descendant, for life,
 * and refuses to change it. So the command's profile gets one rule more, which allows a made-up
 * service by a name of its own (its mark): no such service exists, so it opens nothing, and the
 * kernel says of any process whether its sandbox allows it.
 *
 * - **Why not the environment:** `ps` does not show that of macOS's own programs (`/bin/sh`, `sleep`,
 *   `perl`), and any program can change its own. **Why not following its children** while it runs:
 *   one that starts and leaves between two looks is never seen.
 * - **Asked through osascript,** which can call the C function the system has for it
 *   (`sandbox_check`) with nothing to build.
 * - **What proves that a process is the command's** (`marked`), since it is then killed: its sandbox
 *   refuses a service nobody allows, and *after that* allows the mark. The order is what counts. A
 *   process with no sandbox is allowed everything, and may put one on at any moment: asked for the
 *   mark first, it would seem to have it. A sandbox once on is never widened or taken off, so one
 *   that refused the first and then allows the mark has the mark in it. Both are asked again right
 *   before the kill: a process that is just ending has lost its sandbox, and refuses nothing the
 *   second time. And it must still be the process that was listed, by the system's own number for
 *   it, which no other ever gets.
 * - **Who is asked at all:** processes of this user that began after the command did. One that was
 *   there before cannot be of it. The order is that of the same numbers, which only ever grow, so a
 *   clock set back changes nothing.
 * - **What proves that nothing is left:** one list of the processes, taken in one piece, of which
 *   every one still ran after it was asked, and none is the command's. Whatever the command
 *   left has at every moment at least one process. One that keeps starting itself anew and leaving
 *   is gone each time it is asked, so then nothing is certain, and that is the answer.
 * - **Never trusted blindly.** Beside it runs a process that carries the marks, which must be found
 *   each time, and the script is itself not marked and must not be. If either is otherwise (a later
 *   macOS answers differently, osascript may not run here) nothing is stopped, and the answer is that
 *   it is not certain. Whoever asked then starts nothing more.
 * - **On Linux** the sandbox has processes of its own (`bwrap --unshare-pid --die-with-parent`): they
 *   end with it, and nothing is left to find.
 * - **If the engine ends in the middle,** what still carries a mark is stopped by a helper that
 *   outlives it. If it is killed outright, the next one looks at its start, for the marks that were
 *   written down (../dawgs/trigger-running.ts).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

/** How long the script looks, and when nobody waits for it any more (it ends itself after 8 s). */
const LOOK_MS = 4_000;
const WAIT_MS = 10_000;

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
 * The script. Its arguments are the process that stands for the marked ones, then the marks, with
 * `--since=` the number the command's processes are above ("now": only those begun with the script)
 * and `--within=` the folder a process must work in to be stopped (tests; "" for anywhere).
 *
 * `sandbox_check(pid, operation, filter, ...)` takes the service's name as an extra argument, which
 * Intel Macs read from the fourth register and Apple silicon from the stack: so it is given in both
 * places, with what fills the registers between. 2 is a service by its name, and 0x40000000 keeps
 * the question out of the sandbox's log, which is read for what commands were refused. A process that
 * is not there is refused everything. `proc_listpids` with 4 lists a user's processes in one piece;
 * `proc_pidinfo` with 17 gives the number of a process, with 13 its state (5: it ended, and is only
 * still named) and its flags (4: it is ending), with 9 the folder it works in.
 *
 * It answers "none" (certain), "left" (something is, and could not be stopped) or "unsure"; then its
 * own number, which all begun later are above; then the marked ones it may not stop.
 */
export const SCRIPT = `
function run(argv) {
  ObjC.import("Foundation");
  ObjC.bindFunction("sandbox_check", ["int", ["int", "char *", "int", "char *", "int", "int", "int", "int", "char *"]]);
  ObjC.bindFunction("proc_listpids", ["int", ["unsigned int", "unsigned int", "unsigned long long", "int"]]);
  ObjC.bindFunction("proc_pidinfo", ["int", ["int", "int", "unsigned long long", "unsigned long long", "int"]]);
  ObjC.bindFunction("memmove", ["unsigned long long", ["void *", "void *", "unsigned long"]]);
  ObjC.bindFunction("getuid", ["unsigned int", []]);
  ObjC.bindFunction("kill", ["int", ["int", "int"]]);
  const option = (name) => {
    const found = argv.find((arg) => arg.startsWith("--" + name + "="));
    return found === undefined ? "" : found.slice(name.length + 3);
  };
  const given = argv.filter((arg) => !arg.startsWith("--"));
  const stand = Number(given[0]);
  const marks = given.slice(1);
  const within = option("within");
  const me = $.NSProcessInfo.processInfo.processIdentifier;
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const values = {};
  for (let i = 0; i < 64; i += 1) values[letters[i]] = i;
  const bytesOf = (data, from, length) => {
    const text = data.subdataWithRange($.NSMakeRange(from, length)).base64EncodedStringWithOptions(0).js;
    const bytes = [];
    for (let i = 0; i + 3 < text.length; i += 4) {
      const held =
        (values[text[i]] << 18) | (values[text[i + 1]] << 12) |
        ((values[text[i + 2]] || 0) << 6) | (values[text[i + 3]] || 0);
      bytes.push((held >> 16) & 255, (held >> 8) & 255, held & 255);
    }
    return bytes;
  };
  const numberAt = (bytes, at) =>
    bytes[at] + bytes[at + 1] * 256 + bytes[at + 2] * 65536 + bytes[at + 3] * 16777216;
  const most = 50000;
  // Room to be written to, with its address as a number: memmove of nothing gives it.
  const space = (size) => {
    const data = $.NSMutableData.dataWithLength(size);
    return { data, at: Number($.memmove(data.mutableBytes, data.mutableBytes, 0)) };
  };
  const room = space(4 * most);
  const several = 1000;
  const serials = space(56 * several);
  const state = space(64);
  const place = space(2352);
  const user = $.getuid();
  // This user's processes, the newest first, as they all were at one moment.
  const list = () => {
    const size = $.proc_listpids(4, user, room.at, 4 * most);
    if (size <= 0 || size >= 4 * most) return [];
    const bytes = bytesOf(room.data, 0, size);
    const pids = [];
    for (let at = 0; at + 3 < size; at += 4) pids.push(numberAt(bytes, at));
    return pids;
  };
  // The numbers of several processes, which no other ever gets; 0 for one that is gone. Read from
  // the room all together, since that is what takes long.
  const numbersOf = (pids) => {
    const numbers = [];
    for (let from = 0; from < pids.length; from += several) {
      const some = pids.slice(from, from + several);
      const there = some.map(
        (pid, i) => $.proc_pidinfo(pid, 17, 1, serials.at + 56 * i, 56) === 56,
      );
      const bytes = bytesOf(serials.data, 0, 56 * some.length);
      some.forEach((pid, i) => {
        const at = 56 * i + 16;
        numbers.push(there[i] ? numberAt(bytes, at) + numberAt(bytes, at + 4) * 4294967296 : 0);
      });
    }
    return numbers;
  };
  const numberOf = (pid) => numbersOf([pid])[0];
  // There, and neither ended nor about to: one that is ending has lost its sandbox already.
  const runs = (pid) => {
    if ($.proc_pidinfo(pid, 13, 1, state.at, 64) !== 64) return false;
    const bytes = bytesOf(state.data, 12, 24);
    return numberAt(bytes, 0) !== 5 && (bytes[20] & 4) === 0;
  };
  const worksIn = (pid) => {
    if ($.proc_pidinfo(pid, 9, 0, place.at, 2352) <= 152) return "";
    const bytes = bytesOf(place.data, 152, 1024);
    const end = bytes.indexOf(0);
    return String.fromCharCode(...bytes.slice(0, end < 0 ? 0 : end));
  };
  const mayStop = (pid) => within === "" || (worksIn(pid) + "/").startsWith(within + "/");
  const allows = (pid, name) =>
    $.sandbox_check(pid, "mach-lookup", 2 | 0x40000000, name, 0, 0, 0, 0, name) === 0;
  // Refused first, and then allowed: see the top of the file. Never the other way round.
  const refuses = (pid) => !allows(pid, "dawg-code.mark.nobody");
  const marked = (pid) => refuses(pid) && marks.some((mark) => allows(pid, mark));
  const same = (pid, number) => numberOf(pid) === number;
  // "gone" when it ended, or was ending, before its answer was known: it may have left another, and
  // what it answered then says nothing. So whether it runs is looked at after it was asked.
  const ask = (pid, number) => {
    if (!marked(pid)) return runs(pid) ? "other" : "gone";
    // Another search's stand-in has the marks too, and this besides.
    if (pid !== stand && allows(pid, "dawg-code.mark.stands")) return "other";
    return same(pid, number) ? "marked" : "gone";
  };
  const mine = numberOf(me);
  const stands = numberOf(stand);
  const told = option("since") === "now" ? stands - 1 : Number(option("since") || 0);
  // Lower than that, and the Mac was started again since: the numbers began anew, so all are asked.
  const since = stands > told ? told : 0;
  const sees = () =>
    mine > 0 && stands > 0 && ask(stand, stands) === "marked" && ask(me, mine) === "other" &&
    marks.every((mark) => allows(stand, mark));
  const refused = new Set();
  const end = Date.now() + ${LOOK_MS};
  const look = () => {
    while (!sees()) {
      if (Date.now() > end) return "unsure";
      delay(0.02);
    }
    let none = 0;
    let last = "unsure";
    // Those known to be another's, with their numbers: asked once, as none of them can come to be
    // the command's.
    let known = new Map();
    // The numbers of those that were gone when they were asked.
    let ended = new Set();
    while (none < 2) {
      if (Date.now() > end) return last;
      const pids = list();
      const others = new Map([[stand, stands], [me, mine]]);
      const went = new Set();
      const unknown = [];
      for (const pid of pids) {
        if (known.has(pid)) others.set(pid, known.get(pid));
        else if (pid > 1 && !others.has(pid)) unknown.push(pid);
      }
      const numbers = numbersOf(unknown);
      let found = false;
      for (let i = 0; i < unknown.length; i += 1) {
        const pid = unknown[i];
        const number = numbers[i];
        // One that was there before the command is not even asked.
        const is = number === 0 ? "gone" : number <= since ? "other" : ask(pid, number);
        if (is === "other") others.set(pid, number);
        if (is === "gone") {
          // Still named after it was gone once, it has long left whatever it did leave.
          if (number > 0 && ended.has(number)) others.set(pid, number);
          else went.add(number);
        }
        if (is !== "marked") continue;
        found = true;
        const may = mayStop(pid);
        // Asked once more, in the same order, right before.
        if (!marked(pid) || !same(pid, number)) continue;
        if (!may) {
          refused.add(pid);
          others.set(pid, number);
          continue;
        }
        $.kill(pid, 9);
      }
      known = others;
      ended = went;
      if (found) {
        none = 0;
        last = "left";
      } else if (went.size > 0) {
        last = "unsure";
      } else {
        // Were the list not whole, or the answers not to be trusted, these two would show it.
        if (!pids.includes(stand) || !pids.includes(me) || !sees()) return "unsure";
        // A pid is given again once all have been used, and would hide who has it now. A number
        // never is: those known must still have theirs, or have just ended.
        const now = numbersOf(pids);
        const other = pids.filter(
          (pid, i) => pid > 1 && now[i] > 0 && now[i] !== known.get(pid),
        );
        for (const pid of other) known.delete(pid);
        if (other.length > 0) {
          last = "unsure";
          continue;
        }
        none += 1;
      }
    }
    return "none";
  };
  const answer = look();
  if (ask(stand, stands) === "marked") $.kill(stand, 9);
  return [refused.size > 0 ? "left" : answer, mine, [...refused].join(",")].join(" ");
}
`;

/**
 * Starts the one that stands for the marked ones, whose sleep ends it whatever happens, then the
 * script, which is ended should it hang: the engine may be gone by then.
 */
const LINE = `/usr/bin/sandbox-exec -p "$1" /bin/sleep 20 </dev/null >/dev/null 2>&1 &
stand=$!
script=$2
shift 2
/usr/bin/osascript -l JavaScript -e "$script" "$stand" "$@" &
ask=$!
(trap 'kill $!; exit' TERM; /bin/sleep 8 & wait $!; kill -9 "$ask") </dev/null >/dev/null 2>&1 &
limit=$!
wait "$ask"
kill "$limit"`;

/** What the stand-in may do: run, and nothing else. */
const STAND_IN =
  '(version 1)(deny default)(allow process-exec)(allow file-read*)(allow sysctl-read)(allow mach-lookup (global-name "dawg-code.mark.stands"))';

/**
 * Set by the tests alone: what does not work in this folder is never stopped, whatever its sandbox
 * says. It can only make a search stop less.
 */
export const STOP_WITHIN = "DAWG_TEST_STOP_WITHIN";

function start(
  marks: readonly string[],
  since: number | "now",
  options: { script?: string; within?: string; outlives?: boolean } = {},
) {
  const { script = SCRIPT, within = process.env[STOP_WITHIN] ?? "", outlives = false } = options;
  const args = [...marks, `--since=${since}`, `--within=${within}`];
  return spawn("/bin/sh", ["-c", LINE, "sh", `${STAND_IN}${markRule(marks)}`, script, ...args], {
    cwd: "/",
    // Nothing of the engine's, and no home: the person's own settings and scripts change nothing.
    env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", CFFIXED_USER_HOME: "/var/empty" },
    stdio: outlives ? "ignore" : ["ignore", "pipe", "ignore"],
    detached: true,
  });
}

/** Marks of commands started here and not yet known to have left nothing, with their numbers. */
const held = new Map<string, number>();
let exitHookInstalled = false;

/**
 * A command with this mark starts, its processes above `since`: should the engine end before it is
 * stopped, a helper stops it.
 */
export function holdMark(mark: string, since: number): void {
  held.set(mark, since);
  if (exitHookInstalled || process.platform !== "darwin") return;
  exitHookInstalled = true;
  process.on("exit", () => {
    if (held.size === 0) return;
    try {
      start([...held.keys()], Math.min(...held.values()), { outlives: true }).unref();
    } catch {
      // The next start looks for what was written down.
    }
  });
}

/** What a search found. */
export interface Searched {
  /** It is certain that nothing with the marks is left. */
  clear: boolean;
  /** Every process begun after this search has a higher number; 0 when it could not be told. */
  last: number;
  /** Marked processes that were not stopped, as they work outside the tests' folder. */
  refused: number[];
}

const ANSWER = /^(none|left|unsure) (\d{1,15})(?: ([\d,]+))?$/;

/**
 * Stops every process whose sandbox has one of these marks and whose number is above `since`.
 * `"now"` with a mark nobody has yet: only whether such a search works here. Never throws.
 */
export async function stopMarked(
  marks: readonly string[],
  since: number | "now",
  options: { script?: string; within?: string } = {},
): Promise<Searched> {
  if (marks.length === 0 || process.platform !== "darwin") {
    for (const mark of marks) held.delete(mark);
    return { clear: true, last: 0, refused: [] };
  }
  const said = await new Promise<string>((resolve) => {
    let heard = "";
    try {
      const child = start(marks, since, options);
      const done = () => {
        clearTimeout(timer);
        resolve(heard);
      };
      // It ends itself before this (`LINE`); should it not, nobody waits for it.
      const timer = setTimeout(() => {
        child.stdout?.destroy();
        child.unref();
        resolve("");
      }, WAIT_MS);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (heard.length < 10_000) heard += chunk.toString("latin1");
      });
      child.once("error", done);
      child.once("close", done);
    } catch {
      resolve("");
    }
  });
  const answer = ANSWER.exec(said.trim());
  if (answer === null) return { clear: false, last: 0, refused: [] };
  const refused = (answer[3] ?? "").split(",").flatMap((pid) => (pid === "" ? [] : [Number(pid)]));
  const clear = answer[1] === "none";
  if (clear) for (const mark of marks) held.delete(mark);
  return { clear, last: Number(answer[2]), refused };
}
