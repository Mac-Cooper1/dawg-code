/** Crash reports stay on this Mac, under the data root, and the folder is set before starting. */
import { describe, expect, it } from "vitest";
import { CRASH_REPORTER_OPTIONS, crashDumpsDir, startLocalCrashReports } from "./crash.ts";

function harness(fail: { setPath?: boolean; logs?: boolean } = {}) {
  const calls: string[] = [];
  const logged: string[] = [];
  const deps = {
    setPath: (name: "crashDumps", value: string) => {
      if (fail.setPath) throw new Error("too late");
      calls.push(`setPath ${name} ${value}`);
    },
    setAppLogsPath: (value: string) => {
      if (fail.logs) throw new Error("no");
      calls.push(`setAppLogsPath ${value}`);
    },
    start: (options: unknown) => calls.push(`start ${JSON.stringify(options)}`),
  };
  return { deps, calls, logged, log: (message: string) => logged.push(message) };
}

describe("local crash reports", () => {
  it("never upload", () => {
    expect(CRASH_REPORTER_OPTIONS.uploadToServer).toBe(false);
  });

  it("point the dumps and Electron's logs at the data root, then start", () => {
    const { deps, calls, logged, log } = harness();
    startLocalCrashReports(deps, "/Users/me/.dawg", "/Users/me/.dawg/logs", log);
    expect(calls).toEqual([
      "setAppLogsPath /Users/me/.dawg/logs",
      "setPath crashDumps /Users/me/.dawg/crashes",
      `start ${JSON.stringify({ productName: "dawg-code", uploadToServer: false })}`,
    ]);
    expect(crashDumpsDir("/Users/me/.dawg")).toBe("/Users/me/.dawg/crashes");
    expect(logged).toEqual([]);
  });

  it("do not start when the folder could not be set, and never throw", () => {
    const { deps, calls, logged, log } = harness({ setPath: true });
    expect(() => startLocalCrashReports(deps, "/d", "/d/logs", log)).not.toThrow();
    expect(calls).toEqual(["setAppLogsPath /d/logs"]);
    expect(logged).toEqual(["Crash reports are off: too late"]);
  });

  it("still start when only the logs folder could not be moved", () => {
    const { deps, calls, logged, log } = harness({ logs: true });
    startLocalCrashReports(deps, "/d", "/d/logs", log);
    expect(calls.at(-1)).toMatch(/^start /);
    expect(logged).toEqual(["Could not move Electron's logs folder: no"]);
  });
});
