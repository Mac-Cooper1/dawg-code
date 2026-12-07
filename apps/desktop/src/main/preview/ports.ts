/**
 * Which processes listen on which TCP ports, and whose children they are: how the Preview pane
 * confirms that a server a command printed really is that command's. Both questions go to the OS
 * as argument lists (`lsof`, `ps`), never through a shell, with a time limit and a cap on output.
 */
import { execFile } from "node:child_process";

/** One listening socket. */
export interface Listener {
  pid: number;
  /** The program's short name, as lsof gives it ("node"). */
  command: string;
  port: number;
}

/**
 * Parses `lsof -nP -iTCP -sTCP:LISTEN -Fpcn`: a `p<pid>` line starts a process, `c<name>` names
 * it, and each `n<address>:<port>` is a socket it listens on. Anything else is skipped.
 */
export function parseLsofListeners(output: string): Listener[] {
  const listeners: Listener[] = [];
  const seen = new Set<string>();
  let pid: number | null = null;
  let command = "";
  for (const line of output.split("\n")) {
    const field = line[0];
    const value = line.slice(1).trim();
    if (field === "p") {
      const parsed = Number(value);
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      command = "";
    } else if (field === "c") {
      command = value;
    } else if (field === "n" && pid !== null) {
      // "127.0.0.1:5173", "*:3000", "[::1]:8080"; a "->" would be a connection, not a listener.
      if (value.includes("->")) continue;
      const colon = value.lastIndexOf(":");
      const port = colon === -1 ? Number.NaN : Number(value.slice(colon + 1));
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const key = `${pid}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      listeners.push({ pid, command, port });
    }
  }
  return listeners;
}

/** Parses `ps -A -o pid= -o ppid=` into each process's parent. */
export function parseProcessParents(output: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    parents.set(Number(match[1]), Number(match[2]));
  }
  return parents;
}

/** Whether `pid` is `root` or descends from it, following at most 64 parents. */
export function descendsFrom(pid: number, root: number, parents: ReadonlyMap<number, number>) {
  let current: number | undefined = pid;
  for (let step = 0; step < 64 && current !== undefined && current > 0; step += 1) {
    if (current === root) return true;
    const parent = parents.get(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

/** Runs a program with arguments and answers its output, or null when it could not run. */
export type RunProgram = (file: string, args: string[]) => Promise<string | null>;

const MAX_OUTPUT = 2 * 1024 * 1024;
const TIME_LIMIT_MS = 4000;

/** `execFile` with a time limit and an output cap. lsof's exit code 1 ("found nothing") is fine. */
export const runProgram: RunProgram = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: TIME_LIMIT_MS, maxBuffer: MAX_OUTPUT, encoding: "utf8", env: { LANG: "C" } },
      (error, stdout) => {
        if (error === null) resolve(stdout);
        else if (typeof error.code === "number" && error.code === 1 && !error.killed)
          resolve(stdout);
        else resolve(null);
      },
    );
  });

export interface PortSnapshot {
  listeners: Listener[];
  parents: Map<number, number>;
}

export interface PortProbe {
  /** Every TCP listener this user can see and every process's parent; null when lsof or ps cannot run. */
  snapshot(): Promise<PortSnapshot | null>;
}

export const LSOF = "/usr/sbin/lsof";
export const PS = "/bin/ps";

export function createPortProbe(run: RunProgram = runProgram): PortProbe {
  return {
    async snapshot() {
      const [lsof, ps] = await Promise.all([
        run(LSOF, ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]),
        run(PS, ["-A", "-o", "pid=", "-o", "ppid="]),
      ]);
      if (lsof === null || ps === null) return null;
      return { listeners: parseLsofListeners(lsof), parents: parseProcessParents(ps) };
    },
  };
}

/**
 * Who listens on `port` among `root`'s descendants: "yes" with the listener, "other" when only
 * processes outside that tree do, "none" when nothing listens yet.
 */
export function listenerFor(
  snapshot: PortSnapshot,
  port: number,
  root: number,
): { kind: "yes"; listener: Listener } | { kind: "other" } | { kind: "none" } {
  const onPort = snapshot.listeners.filter((listener) => listener.port === port);
  if (onPort.length === 0) return { kind: "none" };
  const own = onPort.find((listener) => descendsFrom(listener.pid, root, snapshot.parents));
  return own ? { kind: "yes", listener: own } : { kind: "other" };
}
