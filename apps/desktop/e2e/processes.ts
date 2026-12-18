/**
 * Phase 6, milestone 16: the processes an app under test started, so a test can say that quitting
 * left none. Read from `ps`: every process below the app's, and any whose command names the test's
 * own data root (one that was handed to launchd when its parent ended).
 */
import { execFileSync } from "node:child_process";

interface Running {
  pid: number;
  parent: number;
  command: string;
}

function running(): Running[] {
  const listed = execFileSync("/bin/ps", ["-A", "-ww", "-o", "pid=,ppid=,command="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return listed.split("\n").flatMap((line) => {
    const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    return pid === undefined
      ? []
      : [{ pid: Number(pid), parent: Number(parent), command: command ?? "" }];
  });
}

/** The app's process and all those it started, with the command each runs. */
export function processesOf(pid: number, dataRoot: string): Running[] {
  const all = running();
  const found = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const one of all) {
      if (found.has(one.pid) || !found.has(one.parent)) continue;
      found.add(one.pid);
      grew = true;
    }
  }
  return all.filter(
    (one) => found.has(one.pid) || (one.pid !== process.pid && one.command.includes(dataRoot)),
  );
}

/**
 * Those of them still running, and any other that names the data root. A process id taken by
 * another program since is not one of them: its command differs.
 */
export function leftOver(before: readonly Running[], dataRoot: string): string[] {
  return running()
    .filter(
      (one) =>
        before.some((old) => old.pid === one.pid && old.command === one.command) ||
        (one.command.includes(dataRoot) && !one.command.startsWith("/bin/ps")),
    )
    .map((one) => `${one.pid} ${one.command.slice(0, 160)}`);
}
