/**
 * Phase 6, milestone 12: the shapes of runs. A run's id and its outcome are fixed words; a dawg's own
 * limits are put back to the default with null; a report's texts are bounded.
 */
import { describe, expect, it } from "vitest";
import {
  DAWG_RUN_BUDGETS,
  DawgRunBudgetsChangeSchema,
  DawgRunBudgetsSchema,
} from "./dawg-budgets.ts";
import { DawgRunInfoSchema, DawgRunReportSchema, DawgSendMethod } from "./dawg-runs.ts";
import { methods } from "./methods.ts";

const report = {
  outcome: "finished",
  limit: null,
  why: null,
  answer: null,
  workMs: 0,
  tokens: 0,
  files: null,
  homeBytes: null,
  remembered: [],
  unanswered: [],
  notRun: [],
};

describe("runs", () => {
  it("are named by ids of their own, never a path", () => {
    const run = {
      runId: "r-0a1b2c3d4e5f",
      dawgId: "d-abcdefgh",
      sessionId: null,
      run: { cause: "send", from: null },
      asked: "Hi.",
      status: "queued",
      sentAt: 1,
      startedAt: null,
      endedAt: null,
      report: null,
    };
    expect(DawgRunInfoSchema.safeParse(run).success).toBe(true);
    for (const runId of ["r-../../etc", "r-0A1B2C3D4E5F", "0a1b2c3d4e5f", ""]) {
      expect(DawgRunInfoSchema.safeParse({ ...run, runId }).success, runId).toBe(false);
    }
    expect(
      methods["dawg.stop"].params.safeParse({ dawgId: "d-abcdefgh", runId: "r-x" }).success,
    ).toBe(false);
  });

  it("end in one of five ways, a limit by its name", () => {
    expect(DawgRunReportSchema.safeParse(report).success).toBe(true);
    expect(DawgRunReportSchema.safeParse({ ...report, outcome: "done" }).success).toBe(false);
    expect(
      DawgRunReportSchema.safeParse({ ...report, outcome: "limit", limit: "minutesPerRun" })
        .success,
    ).toBe(true);
    expect(DawgRunReportSchema.safeParse({ ...report, limit: "patience" }).success).toBe(false);
    expect(DawgRunReportSchema.safeParse({ ...report, answer: "x".repeat(8002) }).success).toBe(
      false,
    );
  });

  it("take a message of 20,000 characters at most", () => {
    const send = (message: string) =>
      DawgSendMethod.params.safeParse({ dawgId: "d-abcdefgh", message }).success;
    expect(send("x".repeat(20_000))).toBe(true);
    expect(send("x".repeat(20_001))).toBe(false);
    expect(send("")).toBe(false);
  });
});

describe("budgets", () => {
  it("are whole and positive, a dawg's own put back to the default with null", () => {
    expect(DawgRunBudgetsSchema.safeParse({ minutesPerRun: 0 }).success).toBe(false);
    expect(DawgRunBudgetsSchema.safeParse({ runsPerDay: 1.5 }).success).toBe(false);
    expect(DawgRunBudgetsSchema.safeParse({ minutesPerDay: 24 * 60 + 1 }).success).toBe(false);
    expect(DawgRunBudgetsChangeSchema.parse({ tokensPerRun: null, homeBytes: 5 })).toEqual({
      tokensPerRun: null,
      homeBytes: 5,
    });
    expect(DAWG_RUN_BUDGETS).toMatchObject({ minutesPerRun: 30, runsPerDay: 48 });
  });
});
