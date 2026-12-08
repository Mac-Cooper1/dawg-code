/**
 * One session's workflows (Phase 5 spec, "Workflows"; code.claude.com/docs/en/workflows): what a
 * `Workflow` call would run, starting it in the background, the runs people see, stopping them,
 * and relaunching one from its record.
 *
 * - Runs belong to the main session; its SubagentManager owns this manager, binds it, and starts
 *   the runs' agents (`WorkflowLauncher`). A subagent cannot start a workflow.
 * - Each run's state goes out as `workflow.updated`, which the session stores; a session opened
 *   again rebuilds the list from those events, and a run that was still going when the session
 *   stopped is shown stopped. Its records stay on disk, so the model can relaunch it with
 *   `resumeFromRunId` and the agents that completed are not run again (./run.ts).
 * - When a run ends, the main conversation gets a note with its result; a conversation that is
 *   idle is woken with a turn of its own, as for a background agent. The waking message is fixed
 *   text, never the script's: the script's words are not the person's.
 * - Concurrency: the smaller of the documented cap (16, or the machine's CPUs if fewer;
 *   `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` from 1 to 256) and the model's conversation
 *   slots, when they are ours.
 * - Turned off by `disableWorkflows: true` (or `enableWorkflows: false`) in a settings file, or
 *   `CLAUDE_CODE_DISABLE_WORKFLOWS`: a new run is refused with why; a run already going carries on,
 *   as documented.
 * - Review (round 7): a run starts only with the plan its permission check approved, compared by
 *   digest (the script and args together), so a file changed after the prompt, or a card brought
 *   back after a restart, never runs what nobody saw. A saved workflow that needs consent
 *   (./trust.ts) runs only once approved, by name or by its path; any other file of the
 *   project's is shown to the person before every run (`projectCode`).
 * - Round 7 follow-up: a plugin's workflow runs by its name (`<plugin>:<meta.name>`) or its path,
 *   only while the file still holds the text read with its plugin, which the plugin's approval
 *   covers (compat's plugin hash). Any other file in a plugin's folder is refused: a plugin that
 *   is off or waits for approval gives the session nothing to run.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginWorkflow } from "@dawg/compat";
import type { CompatSource, WorkflowPlan, WorkflowRun, WorkflowSource } from "@dawg/protocol";
import type { Emit } from "../loop/types.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { canonicalJson, sha256 } from "../trust/definitions.ts";
import { RECORD_VERSION, type RunRecord, RunWriter, readRun, runDirectory } from "./records.ts";
import { concurrencyCap, type WorkflowLauncher, WorkflowRunner } from "./run.ts";
import {
  isWorkflowFile,
  loadSavedWorkflows,
  type SavedWorkflow,
  type SavedWorkflowSet,
} from "./saved.ts";
import { MAX_SCRIPT_CHARS, type ParsedScript, parseScript } from "./script.ts";
import { workflowsOffByEnvironment } from "./settings.ts";
import { workflowId, workflowNeedsConsent } from "./trust.ts";

export { DISABLE_VARIABLE } from "./settings.ts";
export const RETRIES_VARIABLE = "MAX_STRUCTURED_OUTPUT_RETRIES";
/** How much of a run's result its note carries; the whole of it is in the run's folder. */
const NOTE_RESULT_CHARS = 30_000;
const ARGS_SHOWN_CHARS = 4_000;

/** The `Workflow` tool's input, as documented in the Agent SDK reference. */
export interface WorkflowInput {
  script?: string;
  name?: string;
  scriptPath?: string;
  args?: unknown;
  resumeFromRunId?: string;
  /** Accepted and ignored, as documented. */
  title?: string;
  description?: string;
}

/** What the session lends its workflows. Built by the SubagentManager from its own host. */
export interface WorkflowHost {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly cwd: string;
  readonly projectDir: string;
  readonly emit: Emit;
  now(): number;
  activeTurnId(): string | null;
  closed(): boolean;
  busy(): boolean;
  queueNote(text: string): void;
  wake(text: string): Promise<void>;
  storedEvents(): readonly LoggedEvent[];
  /** The engine's environment with the settings' `env` laid over. */
  environment(): Record<string, string | undefined>;
  /** The model's conversation slots when they are ours, else null. */
  slots(): number | null;
  /** Whether a project file's code may run (the trust store). */
  allows(source: CompatSource): Promise<boolean>;
  /** Whether one definition, by its hash, has consent; absent: `allows` is asked. */
  allowsDefinition?(source: CompatSource, id: string): Promise<boolean>;
  /** Why settings turn workflows off, or null. */
  workflowsOff(): string | null;
}

/** What a call would run, worked out without running anything. */
export interface WorkflowResolution {
  plan: WorkflowPlan;
  parsed: ParsedScript;
  args: unknown;
  /** The saved workflow it runs by name, or null. */
  saved: SavedWorkflow | null;
  /** What a permission rule names: a saved workflow's name, else the digest of script and args. */
  specifier: string;
  /**
   * A file of the project's whose code it runs (a `scriptPath` that is not a saved workflow):
   * the person sees it before it runs, whatever the rules and mode say. Null otherwise.
   */
  projectCode: string | null;
}

export type LaunchResult =
  | { ok: true; output: Record<string, unknown> }
  | { ok: false; error: string; output?: Record<string, unknown> };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What a call would run, as one identity: the script and its args together. A rule that allows
 * one (`Workflow(script:<64 hex digits>)`) allows that script with those args and nothing else.
 */
export function workflowDigest(script: string, args: unknown): string {
  return sha256(
    canonicalJson({ kind: "workflow-call", script, ...(args === undefined ? {} : { args }) }),
  );
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realOrNull(file: string): string | null {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}

/** Reads a script file whole, bounded, without following it into anything but a file. */
function readScriptFile(file: string): string {
  const info = statSync(file);
  if (!info.isFile()) throw new Error(`${file} is not a file.`);
  if (info.size > MAX_SCRIPT_CHARS * 4)
    throw new Error(`${file} is too large to be a workflow script.`);
  const text = readFileSync(file, "utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

const RUN_ID = /^wf-[a-z0-9]{6,32}$/;

export function newRunId(): string {
  return `wf-${randomBytes(4).toString("hex")}`;
}

export class WorkflowManager {
  readonly saved: SavedWorkflowSet;
  #host: WorkflowHost | null = null;
  #launcher: WorkflowLauncher | null = null;
  /** Runs started while this session has been open, by id. */
  readonly #runs = new Map<string, WorkflowRunner>();
  /** Runs of earlier opens, from the stored events. */
  readonly #history = new Map<string, WorkflowRun>();
  #closing = false;
  /** Round 7 follow-up: folders whose files run only as a loaded plugin workflow. */
  readonly #pluginFolders: readonly string[];

  constructor(
    saved: SavedWorkflowSet = { all: [], byName: new Map() },
    /** Round 7 follow-up: plugins' folders (installs and stores, whether on, off or waiting). */
    pluginFolders: readonly string[] = [],
  ) {
    this.saved = saved;
    this.#pluginFolders = pluginFolders.map((dir) => path.resolve(dir));
  }

  static async load(input: {
    homeDir: string;
    cwd: string;
    projectDir: string;
    /** Round 7 follow-up: the workflows of the plugins in force, already approved. */
    plugins?: readonly PluginWorkflow[];
    /** Round 7 follow-up: every plugin folder, whose other files never run as workflows. */
    pluginFolders?: readonly string[];
  }): Promise<WorkflowManager> {
    const saved = await loadSavedWorkflows({
      homeDir: input.homeDir,
      cwd: input.cwd,
      projectDir: input.projectDir,
      ...(input.plugins === undefined ? {} : { plugins: input.plugins }),
    }).catch((): SavedWorkflowSet => ({ all: [], byName: new Map() }));
    return new WorkflowManager(saved, input.pluginFolders ?? []);
  }

  get sessionId(): string | null {
    return this.#host?.sessionId ?? null;
  }

  /** Lends the manager its session, and rebuilds earlier runs from the stored events. */
  bind(host: WorkflowHost, launcher: WorkflowLauncher): void {
    this.#host = host;
    this.#launcher = launcher;
    const latest = new Map<string, WorkflowRun>();
    for (const event of host.storedEvents()) {
      if (event.event !== "workflow.updated") continue;
      const run = (event.payload as unknown as { run: WorkflowRun }).run;
      latest.set(run.runId, run);
    }
    for (const run of latest.values()) {
      if (run.status === "running") {
        const stopped = this.#stoppedView(
          run,
          "The session closed before the run finished.",
          host.now(),
        );
        this.#history.set(run.runId, stopped);
        this.#emit(stopped);
      } else {
        this.#history.set(run.runId, run);
      }
    }
  }

  #stoppedView(run: WorkflowRun, reason: string, now: number): WorkflowRun {
    const phases = run.phases.map((phase) => {
      const counts = { ...phase.counts };
      const moved = counts.pending + counts.queued + counts.running;
      counts.stopped += moved;
      counts.pending = 0;
      counts.queued = 0;
      counts.running = 0;
      return {
        ...phase,
        counts,
        agents: phase.agents.map((agent) =>
          agent.state === "pending" || agent.state === "queued" || agent.state === "running"
            ? {
                ...agent,
                state: "stopped" as const,
                queuePosition: null,
                activity: null,
                endedAt: now,
              }
            : agent,
        ),
      };
    });
    return { ...run, status: "stopped", error: reason, endedAt: now, phases };
  }

  /** Every run of the session, oldest first. */
  list(): WorkflowRun[] {
    const out = [...this.#history.values()].filter((run) => !this.#runs.has(run.runId));
    for (const runner of this.#runs.values()) out.push(runner.snapshot());
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Whether a run is going now. */
  get running(): number {
    let count = 0;
    for (const runner of this.#runs.values()) if (runner.status === "running") count += 1;
    return count;
  }

  /**
   * Why the session's settings or environment turn workflows off, or null. Synchronous, so a call
   * is refused before anyone is asked about it.
   */
  off(): string | null {
    const host = this.#host;
    if (host === null) return null;
    const byEnvironment = workflowsOffByEnvironment(process.env, host.environment());
    if (byEnvironment !== null) return byEnvironment;
    try {
      return host.workflowsOff();
    } catch {
      return null;
    }
  }

  /** The saved workflow a file is, by its path or where it really leads; undefined for none. */
  #savedAt(file: string, real: string | null): SavedWorkflow | undefined {
    return this.saved.all.find((saved) => {
      const at = path.resolve(saved.path);
      if (at === file || (real !== null && at === real)) return true;
      return real !== null && realOrNull(at) === real;
    });
  }

  /**
   * Whether a file is in a plugin's folder, where it was found or where it really is. No folder
   * is exempt as a whole, not even one that holds the project: `resolve` asks `#inProject` first,
   * so a file of the project's (a plugin worked on in place) is project code, shown before every
   * run, and every other file here is refused wherever the project is (F4 review, finding 1).
   */
  #inPluginFolder(file: string, real: string | null): boolean {
    return this.#pluginFolders.some((dir) => {
      const realDir = realOrNull(dir) ?? dir;
      return (
        isWithin(file, dir) || (real !== null && (isWithin(real, dir) || isWithin(real, realDir)))
      );
    });
  }

  /**
   * Round 7 follow-up: a plugin's workflow as it is now, or why it cannot run: the file must
   * still hold the text read with its plugin, the text its approval covers.
   */
  #pluginScript(saved: SavedWorkflow): { script: string } | { error: string } {
    let now: string;
    try {
      now = readScriptFile(saved.path);
    } catch (error) {
      return { error: `The workflow "${saved.name}" could not be read: ${errorText(error)}` };
    }
    if (saved.script === null || now !== saved.script) {
      return {
        error: `The workflow "${saved.name}" changed since this session read its plugin, so it did not run: approving the plugin covered the script as it was. Start a new session; if the plugin's files changed, dawg asks for its approval again.`,
      };
    }
    return { script: now };
  }

  /** Whether a file is the project's: in the project, the working folder or a working directory. */
  #inProject(file: string, real: string | null, roots: readonly string[]): boolean {
    const host = this.#host;
    const all = [...(host === null ? [] : [host.projectDir, host.cwd]), ...roots];
    return all.some((root) => {
      const resolved = path.resolve(root);
      const realRoot = realOrNull(resolved) ?? resolved;
      return (
        isWithin(file, resolved) ||
        (real !== null && (isWithin(real, resolved) || isWithin(real, realRoot)))
      );
    });
  }

  // -------------------------------------------------------------------------------------------
  // What a call would run
  // -------------------------------------------------------------------------------------------

  /**
   * Works out what a call would run, synchronously: the permission check needs it, and must not
   * wait. Reads at most one script file and changes nothing. Never throws. `roots`: the session's
   * working directories, whose files count as the project's.
   */
  resolve(
    input: WorkflowInput,
    cwd: string,
    roots: readonly string[] = [cwd],
  ): WorkflowResolution | { error: string } {
    const host = this.#host;
    if (host === null) return { error: "Workflows are not set up in this session." };
    let script: string;
    let source: WorkflowSource;
    let file: string | null = null;
    let saved: SavedWorkflow | null = null;
    let resumeFrom: string | null = null;
    let projectCode: string | null = null;
    const resume = (input.resumeFromRunId ?? "").trim();
    if (resume !== "") {
      if (!RUN_ID.test(resume))
        return {
          error: `"${resume.slice(0, 40)}" is not a workflow run id: run ids look like wf-1a2b3c4d.`,
        };
      resumeFrom = resume;
    }
    const scriptPath = (input.scriptPath ?? "").trim();
    const name = (input.name ?? "").trim();
    if (scriptPath !== "") {
      file = path.resolve(cwd, scriptPath);
      const real = realOrNull(file);
      const savedHere = this.#savedAt(file, real);
      if (savedHere !== undefined) {
        // A saved workflow named by its path is the saved workflow: the same consent applies.
        if (savedHere.problem !== null) {
          return { error: `The saved workflow at ${file} cannot run: ${savedHere.problem}` };
        }
        saved = savedHere;
        file = savedHere.path;
        source =
          savedHere.source.scope === "user" || savedHere.plugin !== null ? "user" : "project";
      } else if (isWorkflowFile(file) || (real !== null && isWorkflowFile(real))) {
        return {
          error: `${file} is in a workflows folder but is not one of this session's saved workflows, so it cannot run.`,
        };
      } else if (this.#inProject(file, real, roots)) {
        // The project's own file, a plugin worked on in place included: shown before every run.
        source = "file";
        projectCode = file;
      } else if (this.#inPluginFolder(file, real)) {
        // Round 7 follow-up: a plugin's files run only as its workflows, once it is on and approved.
        return {
          error: `${file} is in a plugin's folder but is not one of this session's plugin workflows, so it cannot run. A plugin's workflows run by name once the plugin is on and approved.`,
        };
      } else {
        source = "file";
      }
      if (saved?.plugin != null) {
        const read = this.#pluginScript(saved);
        if ("error" in read) return read;
        script = read.script;
      } else {
        try {
          script = readScriptFile(file);
        } catch (error) {
          return { error: `The script at ${file} could not be read: ${errorText(error)}` };
        }
      }
    } else if (typeof input.script === "string" && input.script.trim() !== "") {
      script = input.script;
      source = "inline";
    } else if (name !== "") {
      saved = this.saved.byName.get(name) ?? null;
      if (saved === null) {
        const names = [...this.saved.byName.keys()].sort();
        const broken = this.saved.all.find((s) => s.name === name && s.problem !== null);
        if (broken !== undefined) {
          return {
            error: `The saved workflow "${name}" (${broken.path}) cannot run: ${broken.problem}`,
          };
        }
        return {
          error:
            names.length === 0
              ? `There is no saved workflow "${name}": this session has none. Write the script and pass it as script instead.`
              : `There is no saved workflow "${name}". Saved workflows: ${names.join(", ")}.`,
        };
      }
      file = saved.path;
      // A plugin's is the person's: they installed it (round 7 follow-up; `plan.plugin` names it).
      source = saved.source.scope === "user" || saved.plugin !== null ? "user" : "project";
      if (saved.plugin !== null) {
        const read = this.#pluginScript(saved);
        if ("error" in read) return read;
        script = read.script;
      } else {
        try {
          // Read again, so what runs is the file as it is now, the same text the prompt shows.
          script = readScriptFile(saved.path);
        } catch (error) {
          return { error: `The saved workflow "${name}" could not be read: ${errorText(error)}` };
        }
      }
    } else if (resumeFrom !== null) {
      // Relaunching with nothing else given runs the earlier run's own script again.
      const dir = runDirectory(host.sessionDir, resumeFrom);
      try {
        script = readScriptFile(path.join(dir, "script.js"));
        const record = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8")) as RunRecord;
        source = record.plan?.source ?? "inline";
        file = record.plan?.path ?? null;
      } catch {
        return { error: this.#nothingToResume(resumeFrom) };
      }
    } else {
      return {
        error:
          "Workflow needs one of script (the script itself), name (a saved workflow) or scriptPath (a script file).",
      };
    }
    if (script.length > MAX_SCRIPT_CHARS) {
      return {
        error: `The script is ${script.length.toLocaleString("en-US")} characters; a workflow script may be at most ${MAX_SCRIPT_CHARS.toLocaleString("en-US")}.`,
      };
    }
    let parsed: ParsedScript;
    try {
      parsed = parseScript(script);
    } catch (error) {
      return { error: errorText(error) };
    }
    let argsText: string | null = null;
    if (input.args !== undefined) {
      const text = JSON.stringify(input.args) ?? "null";
      argsText = text.length > ARGS_SHOWN_CHARS ? `${text.slice(0, ARGS_SHOWN_CHARS - 1)}…` : text;
    }
    const digest = workflowDigest(script, input.args);
    return {
      plan: {
        name: parsed.meta.name,
        description: parsed.meta.description,
        phases: parsed.meta.phases,
        source,
        path: file,
        script,
        args: argsText,
        resumeFrom,
        digest,
        ...(saved?.plugin == null ? {} : { plugin: saved.plugin.name }),
      },
      parsed,
      args: input.args,
      saved,
      // A saved workflow is named by its name (`Workflow(audit-routes)`); anything else by the
      // whole digest of its script and args, so an approval never stretches to a script or args
      // nobody saw.
      specifier: saved !== null ? saved.name : `script:${digest.slice("sha256:".length)}`,
      projectCode,
    };
  }

  #nothingToResume(runId: string): string {
    return `nothing to resume: run ${runId} has no saved results in this session. Start the workflow over as a new run, without resumeFromRunId.`;
  }

  // -------------------------------------------------------------------------------------------
  // Starting
  // -------------------------------------------------------------------------------------------

  /**
   * Starts a run in the background, or says why it cannot start. Never throws. `approved`: the
   * plan the call's permission check approved; the run starts only if what it would run now has
   * the same digest, and never without one.
   */
  async launch(
    input: WorkflowInput,
    cwd: string,
    approved: WorkflowPlan | undefined,
  ): Promise<LaunchResult> {
    const host = this.#host;
    const launcher = this.#launcher;
    if (host === null || launcher === null)
      return { ok: false, error: "Workflows are not set up in this session." };
    if (this.#closing || host.closed()) return { ok: false, error: "The session is closing." };
    const off = this.off();
    if (off !== null) return { ok: false, error: off };
    const resolved = this.resolve(input, cwd);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    // Fails closed: no recorded approval (a card from an older dawg, a check that could not
    // resolve the call) runs nothing.
    if (approved?.digest === undefined) {
      return {
        ok: false,
        error:
          "Nothing ran: no approval of this exact script is on record for this call. Call Workflow again to be asked about it.",
      };
    }
    if (approved.digest !== resolved.plan.digest) {
      return {
        ok: false,
        error:
          "Nothing ran: the script or its args changed after they were approved. Call Workflow again to be asked about the script as it is now.",
      };
    }
    // A saved workflow someone else may have written runs only with the person's consent for
    // this exact script (./trust.ts): the project's, and those in Claude Code's folder at home.
    const saved = resolved.saved;
    // A plugin's workflow is covered by its plugin's approval, checked when the session read it;
    // `resolve` above ran it only while the file still holds that text.
    if (saved !== null && saved.plugin === null && workflowNeedsConsent(saved.source)) {
      const id = workflowId({
        path: saved.path,
        script: resolved.plan.script,
        source: saved.source,
      });
      const allowed =
        host.allowsDefinition !== undefined
          ? await host.allowsDefinition(saved.source, id).catch(() => false)
          : await host.allows(saved.source).catch(() => false);
      if (!allowed) {
        const from =
          saved.source.scope === "user"
            ? "Claude Code's workflows folder in the user's home"
            : "the project's files";
        return {
          ok: false,
          error: `The saved workflow "${saved.name}" (${saved.path}) comes from ${from} and has not been approved, so it did not run. It runs only once the user approves it in the project's code approvals: tell them it is waiting there.`,
        };
      }
    }
    // Relaunching: the earlier run's records, and never while its agents are still at work.
    let previous = null;
    if (resolved.plan.resumeFrom !== null) {
      const earlier = this.#runs.get(resolved.plan.resumeFrom);
      if (earlier !== undefined && (earlier.status === "running" || earlier.working > 0)) {
        return {
          ok: false,
          error: `Run ${resolved.plan.resumeFrom} is still running or its agents have not all stopped yet. Wait for it to end, or stop it first, then relaunch.`,
        };
      }
      previous = await readRun(runDirectory(host.sessionDir, resolved.plan.resumeFrom));
      if (previous === null)
        return { ok: false, error: this.#nothingToResume(resolved.plan.resumeFrom) };
    }

    let runId = newRunId();
    while (this.#runs.has(runId) || this.#history.has(runId)) runId = newRunId();
    const env = host.environment();
    const notes: string[] = [];
    const { cap, problem } = concurrencyCap(env);
    if (problem !== null) notes.push(problem);
    const slots = host.slots();
    const concurrency = Math.max(1, slots === null ? cap : Math.min(cap, slots));
    let maxAttempts = 5;
    const retries = (env[RETRIES_VARIABLE] ?? "").trim();
    if (retries !== "") {
      const n = Number(retries);
      if (Number.isInteger(n) && n >= 1 && n <= 20) maxAttempts = n;
      else
        notes.push(
          `${RETRIES_VARIABLE} must be a whole number from 1 to 20, so "${retries.slice(0, 20)}" was ignored.`,
        );
    }
    if (input.title !== undefined || input.description !== undefined) {
      notes.push(
        "The call's title and description are not used: the script's meta names and describes the run.",
      );
    }

    const writer = new RunWriter(runDirectory(host.sessionDir, runId));
    const { script: _script, ...planWithoutScript } = resolved.plan;
    try {
      await writer.begin(
        {
          version: RECORD_VERSION,
          runId,
          plan: planWithoutScript,
          ...(resolved.args === undefined ? {} : { args: resolved.args }),
          resumedFrom: resolved.plan.resumeFrom,
          startedAt: host.now(),
        },
        resolved.plan.script,
      );
    } catch (error) {
      return {
        ok: false,
        error: `The run could not be recorded, so it was not started: ${errorText(error)}`,
      };
    }

    const runner = new WorkflowRunner({
      runId,
      plan: resolved.plan,
      parsed: resolved.parsed,
      args: resolved.args,
      turnId: host.activeTurnId(),
      writer,
      previous,
      launcher,
      concurrency,
      limits: { maxAttempts },
      notes,
      now: () => host.now(),
      onUpdate: (run) => this.#emit(run),
    });
    const base = {
      taskId: runId,
      taskType: "local_workflow",
      workflowName: resolved.plan.name,
      runId,
      scriptPath:
        resolved.plan.source === "file" && resolved.plan.path !== null
          ? resolved.plan.path
          : writer.scriptPath,
      transcriptDir: path.join(host.sessionDir, "subagents"),
    };
    const syntax = await runner.prepare();
    if (syntax !== null) {
      return {
        ok: false,
        error: syntax,
        output: { status: "async_launched", ...base, error: syntax },
      };
    }
    this.#runs.set(runId, runner);
    void runner.run().then(() => this.#ended(runner));
    const summary = [
      `Started workflow ${resolved.plan.name} as ${runId} in the background`,
      resolved.plan.phases.length === 0
        ? ""
        : ` (phases: ${resolved.plan.phases.map((p) => p.title).join(", ")})`,
      `, up to ${concurrency} agent${concurrency === 1 ? "" : "s"} at a time`,
      previous === null
        ? "."
        : `, relaunching ${resolved.plan.resumeFrom}: agents that completed there return their recorded results.`,
    ].join("");
    return {
      ok: true,
      output: {
        status: "async_launched",
        ...base,
        summary,
        ...(notes.length === 0 ? {} : { warning: notes.join(" ") }),
      },
    };
  }

  /** A run ended: the main conversation hears of it, and an idle one wakes to act on it. */
  async #ended(runner: WorkflowRunner): Promise<void> {
    const host = this.#host;
    if (host === null) return;
    const run = runner.snapshot();
    const dir = runDirectory(host.sessionDir, run.runId);
    let resultNote = "";
    if (run.status === "completed" && runner.fullResult !== null) {
      const full = runner.fullResult;
      const file = path.join(dir, "result.json");
      await writeFile(file, full, "utf8").catch(() => {});
      resultNote =
        full.length > NOTE_RESULT_CHARS
          ? `Its result, as JSON (the first ${NOTE_RESULT_CHARS.toLocaleString("en-US")} of ${full.length.toLocaleString("en-US")} characters; all of it is in ${file}):\n\n${full.slice(0, NOTE_RESULT_CHARS)}`
          : `Its result, as JSON:\n\n${full}`;
    }
    if (this.#closing || host.closed()) return;
    const who = `Workflow ${run.runId} (${run.name})`;
    const agents = `${run.agentCount} agent${run.agentCount === 1 ? "" : "s"}`;
    let note: string;
    switch (run.status) {
      case "completed":
        note = `${who} finished after ${agents}. ${resultNote}`;
        break;
      case "failed":
        note = `${who} failed after ${agents}: ${run.error ?? "no reason was given"}. To try again, call Workflow with resumeFromRunId "${run.runId}": agents that completed return their recorded results.`;
        break;
      case "stopped":
        note = `${who} was stopped after ${agents}: ${run.error ?? "stopped"}. It can be relaunched with resumeFromRunId "${run.runId}" if the user asks.`;
        break;
      default:
        return;
    }
    host.queueNote(note);
    if (run.status === "stopped" || host.busy()) return;
    // Fixed words: the script's text never becomes a message of the person's.
    void host
      .wake(`Workflow ${run.runId} ${run.status === "failed" ? "failed" : "finished"}.`)
      .catch(() => {
        // Busy after all: the note waits for the turn's next safe point.
      });
  }

  // -------------------------------------------------------------------------------------------
  // Stopping
  // -------------------------------------------------------------------------------------------

  /** Stops a running run and its agents. False when it had already ended; throws for an unknown one. */
  async stop(runId: string, reason = "Stopped by you."): Promise<boolean> {
    const runner = this.#runs.get(runId);
    if (runner === undefined) {
      if (this.#history.has(runId)) return false;
      throw new Error(`There is no workflow run ${runId} in this session.`);
    }
    return runner.stop(reason);
  }

  /** Stops every run and waits for their agents, before the session closes. */
  async close(): Promise<void> {
    this.#closing = true;
    await Promise.all(
      [...this.#runs.values()].map((runner) =>
        runner.stop("The session closed.").catch(() => false),
      ),
    );
  }

  #emit(run: WorkflowRun): void {
    const host = this.#host;
    if (host === null || host.closed()) return;
    try {
      host.emit("workflow.updated", { run });
    } catch {
      // A session closing under the run has nowhere to report it.
    }
  }
}
