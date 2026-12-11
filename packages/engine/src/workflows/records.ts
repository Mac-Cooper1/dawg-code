/**
 * What a workflow run keeps with its session, so it can be read, resumed and relaunched
 * (code.claude.com/docs/en/workflows, "Resume after a pause"): under the session's side folder,
 *
 *   workflows/<runId>/script.js     the script as it ran (the tool's `scriptPath`)
 *   workflows/<runId>/run.json      its plan, `args` and the run it resumed
 *   workflows/<runId>/agents.jsonl  each agent() call: started, then how it ended and its reply
 *
 * A call's record carries a key: a hash of its task and options. A relaunch replays the old
 * records in the order the script starts agents (./run.ts). The files are written as the run
 * goes, so a run cut short by dawg quitting can be resumed after a restart.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkflowPlan } from "@dawg/protocol";

export const RECORD_VERSION = 1;

/** How a call ended, as a relaunch reads it. */
export type CallStatus =
  /** Started and never ended: it was running when the run or dawg stopped. */
  | "started"
  /** The script accepted its reply. */
  | "completed"
  /** It failed, was refused, its reply never matched its schema, or the person stopped it alone. */
  | "failed"
  /** It was running when the whole run was stopped: that does not count as failing. */
  | "stopped";

export interface CallRecord {
  index: number;
  key: string;
  status: CallStatus;
  /** What the call asked (on the record of its start): its label, task and options as JSON. */
  label?: string;
  prompt?: string;
  options?: string;
  /** Its subagent, once it has one. */
  agentId?: string | null;
  /** The reply the script accepted (completed only). */
  text: string | null;
  /** The order in which replies reached the script (completed only), from 0. */
  rank: number | null;
  /**
   * Round 8: the attempt the record is about, when not the first: a stalled or restarted agent
   * starts over as a new subagent, recorded as started again, so a relaunch starts it over too.
   */
  attempt?: number;
}

export interface RunRecord {
  version: number;
  runId: string;
  plan: Omit<WorkflowPlan, "script">;
  /** The call's `args`, as given; absent when none. */
  args?: unknown;
  resumedFrom: string | null;
  startedAt: number;
}

export function runDirectory(sessionDir: string, runId: string): string {
  return path.join(sessionDir, "workflows", runId);
}

/** A call's key: its task and its options, so a changed task or option misses the record. */
export function callKey(prompt: string, options: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify([prompt, sortKeys(options)]))
    .digest("hex");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Appends a run's records in order, one write at a time, and never throws. */
export class RunWriter {
  readonly dir: string;
  #queue: Promise<void> = Promise.resolve();
  #failed: string | null = null;

  constructor(dir: string) {
    this.dir = dir;
  }

  get scriptPath(): string {
    return path.join(this.dir, "script.js");
  }

  /** Why a write failed, once one has; the run goes on without a full record. */
  get problem(): string | null {
    return this.#failed;
  }

  async begin(record: RunRecord, script: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.scriptPath, script, "utf8");
    await writeFile(
      path.join(this.dir, "run.json"),
      `${JSON.stringify(record, null, 2)}\n`,
      "utf8",
    );
  }

  call(record: CallRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    this.#queue = this.#queue
      .then(() => appendFile(path.join(this.dir, "agents.jsonl"), line, "utf8"))
      .catch((error: unknown) => {
        this.#failed ??= error instanceof Error ? error.message : String(error);
      });
  }

  /** Resolves once every record so far is written. */
  flush(): Promise<void> {
    return this.#queue;
  }
}

export interface StoredRun {
  record: RunRecord;
  script: string;
  /** The latest record of each call, by index. */
  calls: Map<number, CallRecord>;
}

/** An earlier run's files, or null when there are none to resume from. */
export async function readRun(dir: string): Promise<StoredRun | null> {
  let record: RunRecord;
  let script: string;
  try {
    record = JSON.parse(await readFile(path.join(dir, "run.json"), "utf8")) as RunRecord;
    script = await readFile(path.join(dir, "script.js"), "utf8");
  } catch {
    return null;
  }
  if (record?.version !== RECORD_VERSION || typeof script !== "string") return null;
  const calls = new Map<number, CallRecord>();
  let text = "";
  try {
    text = await readFile(path.join(dir, "agents.jsonl"), "utf8");
  } catch {
    // No agent had started.
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const call = JSON.parse(line) as CallRecord;
      if (Number.isSafeInteger(call.index) && typeof call.key === "string")
        calls.set(call.index, call);
    } catch {
      // A line cut short by a crash: that call starts over.
    }
  }
  return { record, script, calls };
}
