/**
 * Phase 6, milestone 16: the processes an app under test started, so a test can say that quitting
 * left none. Read from `ps`: every process below the app's, and any whose command names the test's
 * own data root (one that was handed to launchd when its parent ended).
 */
import { execFileSync } from "node:child_process";

interface Running {
  pid: number;
  parent: number;
  /** When it began, as `ps` writes it. */
  began: string;
  command: string;
}

function running(): Running[] {
  const listed = execFileSync("/bin/ps", ["-A", "-ww", "-o", "pid=,ppid=,lstart=,command="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { LC_ALL: "C", TZ: "UTC" },
  });
  return listed.split("\n").flatMap((line) => {
    const [, pid, parent, began, command] =
      /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\w+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line) ?? [];
    return pid === undefined
      ? []
      : [{ pid: Number(pid), parent: Number(parent), began: began ?? "", command: command ?? "" }];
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

/**
 * Ends those of them that still run: only what the app under test started, and only while its id,
 * its start and its command are what they were then.
 */
export function endLeftOver(before: readonly Running[]): void {
  const now = running();
  for (const old of before) {
    const same = now.some(
      (one) => one.pid === old.pid && one.began === old.began && one.command === old.command,
    );
    if (!same || old.pid === process.pid) continue;
    try {
      process.kill(old.pid, "SIGKILL");
    } catch {
      // It ended meanwhile.
    }
  }
}
