/**
 * Round 7: a workflow run in the mock engine, as the real engine shows one (protocol
 * workflows.ts): a prompt that asks for a workflow gets a Workflow call that starts a run in the
 * background, and the run's progress arrives as `workflow.updated` events while the session is
 * idle, each carrying the run whole.
 *
 * The run has two declared phases. In "Find" one agent lists the route files; in "Audit" one
 * agent per file starts: the first fails, the second waits for the model, then runs, and keeps
 * running for two minutes of real time whatever the playback speed, so a demo or an end-to-end
 * test has time to press Stop. `workflow.cancel` stops the run and the agents still going.
 *
 * Nothing runs: no script, no agent. The agents have no subagent of their own here (`agentId`
 * null), so the Tasks pane offers no transcript to open for them.
 *
 * Round 8: `workflow.pause` holds the run where it is (its next step waits for the resume),
 * `workflow.restartAgent` starts a running agent's next attempt, and `workflow.save` keeps the
 * script's name as a saved workflow (nothing is written to disk) and sends the session its
 * workflow commands, so the `/` menu lists it.
 */
import type {
  CommandInfo,
  MethodResult,
  WorkflowAgent,
  WorkflowCounts,
  WorkflowPhase,
  WorkflowRun,
  WorkflowSaveLocation,
} from "@dawg/protocol";
import { ErrorCodes, RpcError } from "@dawg/protocol";
import type { MockClock } from "./api.ts";
import { IDLE, WORKING } from "./generate.ts";
import { type Step, scaledDelay } from "./player.ts";
import type { MockSession } from "./session.ts";

/** How long the last Audit agent runs, in real time: not scaled, so there is time to stop it. */
export const MOCK_WORKFLOW_HOLD_MS = 120_000;

const WORKFLOW_WORDS = /\bworkflows?\b/i;

/** Whether a prompt asks for the scripted workflow run. */
export function asksForWorkflow(text: string): boolean {
  return WORKFLOW_WORDS.test(text);
}

const NAME = "audit-routes";
const DESCRIPTION = "Audit every route handler for missing auth checks";
const FILES = ["src/routes/users.ts", "src/routes/admin.ts"];

/** The script the model "wrote": shown as the call's input. */
const SCRIPT = [
  "export const meta = {",
  `  name: "${NAME}",`,
  `  description: "${DESCRIPTION}",`,
  '  phases: ["Find", "Audit"],',
  "};",
  "",
  'phase("Find");',
  "const listed = await agent(",
  '  "List the route files under src/routes, one path per line.",',
  '  { label: "List the route files" },',
  ");",
  'const files = listed.split("\\n").filter(Boolean);',
  'log("Found " + files.length + " route files.");',
  "",
  'phase("Audit");',
  "const findings = await parallel(",
  "  files.map((file) => () =>",
  '    agent("Audit " + file + " for handlers without an auth check.", { label: file }),',
  "  ),",
  ");",
  'return findings.filter(Boolean).join("\\n");',
  "",
].join("\n");

/** Demo delays at a playback speed: instant when playback is. */
function demoDelay(ms: number, speed: number): number {
  return Number.isFinite(speed) ? ms / speed : 0;
}

export interface WorkflowHost {
  clock: MockClock;
  speed(): number;
  homeDir: string;
  /** Whether the session still exists. */
  alive(session: MockSession): boolean;
}

interface LiveRun {
  run: WorkflowRun;
  timer: unknown;
  /** Round 8: the step it waits on, taken again from its start after a resume. */
  stage: number;
}

/** Round 8: an agent's attempts, the first one included, as in the real engine. */
export const MOCK_MAX_ATTEMPTS = 6;

/** Round 8: what `workflow.save` accepts as a name (the engine's rule). */
const SAVE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A name that can be typed as a command. */
const TYPEABLE = /^[a-z][a-z0-9_-]*$/;

/** Round 8: a saved workflow, by its file. */
interface SavedWorkflow {
  name: string;
  location: WorkflowSaveLocation;
  /** The project it was saved in; null for the person's own folder. */
  projectDir: string | null;
  description: string;
}

export class MockWorkflows {
  readonly #host: WorkflowHost;
  /** Runs still going, per session, by run id. */
  readonly #live = new Map<string, Map<string, LiveRun>>();
  /** Round 8: what `workflow.save` kept, by path. */
  readonly #saved = new Map<string, SavedWorkflow>();
  #counter = 0;

  constructor(host: WorkflowHost) {
    this.#host = host;
  }

  #newRunId(): string {
    this.#counter += 1;
    return `wf-${(0x3a7c0000 + this.#counter * 0x2b5d).toString(16).padStart(8, "0").slice(-8)}`;
  }

  /** A prompt that asks for a workflow: the model starts one, and the turn ends while it runs. */
  turn(session: MockSession, text: string): { turnId: string; steps: Step[] } {
    session.emit("session.status", { ...WORKING, message: "Working" });
    const turnId = session.ids.fresh("turn");
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text }], mentions: [] },
      command: null,
    });
    const speed = this.#host.speed();
    const messageId = session.ids.fresh("message");
    const toolCallId = session.ids.fresh("call");
    const runId = this.#newRunId();
    const intro =
      "I'll run a workflow: one agent lists the route files, then one agent audits each file.";
    const steps: Step[] = [
      {
        delay: scaledDelay(500, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId });
          session.emit("message.delta", { turnId, messageId, text: intro });
          session.emit("message.finished", {
            turnId,
            messageId,
            text: intro,
            reasoning: null,
            toolCalls: [{ toolCallId, toolName: "Workflow" }],
          });
          session.emit("tool.started", {
            turnId,
            messageId,
            toolCallId,
            toolName: "Workflow",
            input: { script: SCRIPT },
          });
        },
      },
      {
        delay: scaledDelay(300, speed),
        run: () => {
          this.#start(session, runId, turnId);
          session.emit("tool.finished", {
            turnId,
            toolCallId,
            toolName: "Workflow",
            outcome: "success",
            content: [
              {
                type: "text",
                text: `(mock engine) Workflow ${runId} (${NAME}) started in the background. Nothing runs; its agents are made up.`,
              },
            ],
            display: null,
            durationMs: 300,
          });
        },
      },
      ...replySteps(
        session,
        speed,
        turnId,
        `The workflow ${NAME} runs in the background; follow it in the Tasks pane.`,
      ),
    ];
    return { turnId, steps };
  }

  /** `workflow.cancel`: false when the run had already ended. */
  cancel(session: MockSession, runId: string): boolean {
    const live = this.#live.get(session.id)?.get(runId);
    if (live === undefined) {
      const known = session.state.workflows.has(runId);
      if (!known) {
        throw new RpcError(ErrorCodes.InvalidParams, `No workflow run ${runId} in this session.`);
      }
      return false;
    }
    this.#host.clock.clearTimeout(live.timer);
    this.#end(session, live, "stopped", { error: "Stopped by you." });
    return true;
  }

  /** Round 8: `workflow.pause`. Its next step waits; the agent at work shows as it was. */
  pause(session: MockSession, runId: string): { paused: boolean; reason: string | null } {
    const live = this.#running(session, runId);
    if (live === null) return { paused: false, reason: "That workflow has already ended." };
    if (live.run.paused !== true) {
      this.#host.clock.clearTimeout(live.timer);
      live.timer = null;
      this.#update(session, live, (run) => {
        run.paused = true;
      });
    }
    return { paused: true, reason: null };
  }

  /** Round 8: `workflow.resume`. The step it waited on starts again from its beginning. */
  resume(session: MockSession, runId: string): { resumed: boolean; reason: string | null } {
    const live = this.#running(session, runId);
    if (live === null) return { resumed: false, reason: "That workflow has already ended." };
    if (live.run.paused === true) {
      this.#update(session, live, (run) => {
        run.paused = false;
      });
      this.#next(session, live, live.stage);
    }
    return { resumed: true, reason: null };
  }

  /** Round 8: `workflow.restartAgent`. A running agent starts its next attempt. */
  restartAgent(
    session: MockSession,
    runId: string,
    index: number,
  ): { restarted: boolean; reason: string | null } {
    const live = this.#running(session, runId);
    if (live === null) return { restarted: false, reason: "That workflow has already ended." };
    const found = live.run.phases.flatMap((p) => p.agents).find((a) => a.index === index);
    if (found === undefined) {
      return { restarted: false, reason: `The workflow has no agent ${index}.` };
    }
    if (found.state !== "running") {
      return { restarted: false, reason: "Only a running agent can be restarted." };
    }
    const attempt = (found.attempt ?? 1) + 1;
    if (attempt > MOCK_MAX_ATTEMPTS) {
      return {
        restarted: false,
        reason: `That agent has had all ${MOCK_MAX_ATTEMPTS} of its attempts.`,
      };
    }
    const now = this.#host.clock.now();
    this.#update(session, live, (run) => {
      run.phases = run.phases.map((p) =>
        p.agents.some((a) => a.index === index)
          ? phase(
              p.title,
              p.agents.map((a) =>
                a.index === index
                  ? {
                      ...a,
                      attempt,
                      retryReason: "restarted" as const,
                      activity: null,
                      startedAt: now,
                    }
                  : a,
              ),
              p.declared,
            )
          : p,
      );
    });
    return { restarted: true, reason: null };
  }

  /**
   * Round 8: `workflow.save`. Kept here, not written to disk; a name already saved there needs
   * `overwrite`. The session is sent its workflow commands with the new one.
   */
  save(
    session: MockSession,
    runId: string,
    options: { name?: string; location?: WorkflowSaveLocation; overwrite?: boolean },
  ): MethodResult<"workflow.save"> {
    const run = session.state.workflows.get(runId);
    if (run === undefined) {
      throw new RpcError(ErrorCodes.InvalidParams, `No workflow run ${runId} in this session.`);
    }
    const name = options.name ?? run.name;
    if (!SAVE_NAME.test(name)) {
      return {
        saved: false,
        path: null,
        name,
        exists: false,
        reason:
          "A saved workflow's name is letters, digits, dots, dashes and underscores, 64 at most, starting with a letter or digit.",
      };
    }
    const location = options.location ?? "project";
    const projectDir = location === "user" ? null : session.settings.projectDir;
    const folder =
      projectDir === null
        ? `${this.#host.homeDir}/.dawg/workflows`
        : `${projectDir}/.dawg/workflows`;
    const path = `${folder}/${name}.js`;
    if (this.#saved.has(path) && options.overwrite !== true) {
      return {
        saved: false,
        path,
        name,
        exists: true,
        reason: `A saved workflow called ${name} is already there.`,
      };
    }
    this.#saved.set(path, { name, location, projectDir, description: run.description });
    session.emit("workflowCommands.updated", { commands: this.commandsFor(session) });
    return { saved: true, path, name, exists: false, reason: null };
  }

  /** Round 8: the saved workflows a session can run as commands: its project's, then the person's. */
  commandsFor(session: MockSession): (CommandInfo & { workflow: true })[] {
    const out: (CommandInfo & { workflow: true })[] = [];
    const seen = new Set<string>();
    const saved = [...this.#saved.values()].filter(
      (s) => s.projectDir === null || s.projectDir === session.settings.projectDir,
    );
    // The project's own come first, as `.dawg` in the project wins over the person's folder.
    saved.sort((a, b) => Number(a.projectDir === null) - Number(b.projectDir === null));
    for (const s of saved) {
      const command = s.name.toLowerCase();
      if (!TYPEABLE.test(command) || seen.has(command)) continue;
      seen.add(command);
      out.push({
        name: command,
        description: s.description === "" ? "A saved workflow" : s.description,
        argumentHint: "[args]",
        source: s.location,
        kind: "command",
        workflow: true,
      });
    }
    return out;
  }

  /** A run of the session still going, or null when it ended; unknown runs are refused. */
  #running(session: MockSession, runId: string): LiveRun | null {
    const live = this.#live.get(session.id)?.get(runId);
    if (live !== undefined) return live;
    if (!session.state.workflows.has(runId)) {
      throw new RpcError(ErrorCodes.InvalidParams, `No workflow run ${runId} in this session.`);
    }
    return null;
  }

  /** The session went away: its runs' timers stop. */
  forget(sessionId: string): void {
    for (const live of this.#live.get(sessionId)?.values() ?? []) {
      this.#host.clock.clearTimeout(live.timer);
    }
    this.#live.delete(sessionId);
  }

  // --- The run ------------------------------------------------------------------------------

  #start(session: MockSession, runId: string, turnId: string): void {
    const now = this.#host.clock.now();
    const run: WorkflowRun = {
      runId,
      name: NAME,
      description: DESCRIPTION,
      status: "running",
      phases: [declared("Find"), declared("Audit")],
      logs: [],
      agentCount: 0,
      result: null,
      error: null,
      startedAt: now,
      endedAt: null,
      turnId,
      scriptPath: `${this.#host.homeDir}/.dawg/workflows/runs/${runId}/script.js`,
      resumedFrom: null,
      notes: [],
    };
    const live: LiveRun = { run, timer: null, stage: 0 };
    let runs = this.#live.get(session.id);
    if (runs === undefined) {
      runs = new Map();
      this.#live.set(session.id, runs);
    }
    runs.set(runId, live);
    session.emit("workflow.updated", { run });
    this.#next(session, live, 0);
  }

  /** The run's next stage, after its delay. */
  #next(session: MockSession, live: LiveRun, stage: number): void {
    const speed = this.#host.speed();
    const stages: { delay: number; apply: () => void }[] = [
      {
        // Find: the first agent starts.
        delay: demoDelay(800, speed),
        apply: () =>
          this.#update(session, live, (run) => {
            run.phases = [
              phase("Find", [
                agent(0, "List the route files", "Find", {
                  state: "running",
                  startedAt: this.#host.clock.now(),
                  activity: "Search src/routes for route handlers",
                }),
              ]),
              declared("Audit"),
            ];
            run.agentCount = 1;
          }),
      },
      {
        // It finds two files; Audit starts one agent per file, the second waits for the model.
        delay: demoDelay(2_000, speed),
        apply: () =>
          this.#update(session, live, (run) => {
            const now = this.#host.clock.now();
            run.phases = [
              phase("Find", [
                agent(0, "List the route files", "Find", {
                  state: "completed",
                  startedAt: run.phases[0]?.agents[0]?.startedAt ?? null,
                  endedAt: now,
                  result: FILES.join(", "),
                }),
              ]),
              phase("Audit", [
                agent(1, FILES[0] as string, "Audit", {
                  state: "running",
                  startedAt: now,
                  activity: `Read ${FILES[0]}`,
                }),
                agent(2, FILES[1] as string, "Audit", { state: "queued", queuePosition: 1 }),
              ]),
            ];
            run.logs = [`Found ${FILES.length} route files.`];
            run.agentCount = 3;
          }),
      },
      {
        // The first audit fails; the second gets the model.
        delay: demoDelay(1_500, speed),
        apply: () =>
          this.#update(session, live, (run) => {
            const now = this.#host.clock.now();
            const audit = run.phases[1] as WorkflowPhase;
            run.phases[1] = phase("Audit", [
              {
                ...(audit.agents[0] as WorkflowAgent),
                state: "failed",
                activity: null,
                endedAt: now,
                error: "The model's server stopped answering.",
              },
              {
                ...(audit.agents[1] as WorkflowAgent),
                state: "running",
                queuePosition: null,
                startedAt: now,
                activity: `Read ${FILES[1]}`,
              },
            ]);
          }),
      },
      {
        // Unless stopped, the last agent finishes and the script returns.
        delay: MOCK_WORKFLOW_HOLD_MS,
        apply: () => {
          const now = this.#host.clock.now();
          const finding = "deleteUser has no auth check.";
          const audit = live.run.phases[1] as WorkflowPhase;
          const phases = [
            live.run.phases[0] as WorkflowPhase,
            phase("Audit", [
              audit.agents[0] as WorkflowAgent,
              {
                ...(audit.agents[1] as WorkflowAgent),
                state: "completed",
                activity: null,
                endedAt: now,
                result: finding,
              },
            ]),
          ];
          this.#end(session, { ...live, run: { ...live.run, phases } }, "completed", {
            result: `${FILES[1]}: ${finding}`,
          });
        },
      },
    ];
    const current = stages[stage];
    if (current === undefined) return;
    live.stage = stage;
    live.timer = this.#host.clock.setTimeout(() => {
      if (!this.#host.alive(session)) return;
      current.apply();
      if (this.#live.get(session.id)?.has(live.run.runId) === true) {
        this.#next(session, live, stage + 1);
      }
    }, current.delay);
  }

  #update(session: MockSession, live: LiveRun, change: (run: WorkflowRun) => void): void {
    const run: WorkflowRun = { ...live.run, phases: [...live.run.phases] };
    change(run);
    live.run = run;
    session.emit("workflow.updated", { run });
  }

  /** The run ends: agents still going stop with it. */
  #end(
    session: MockSession,
    live: LiveRun,
    status: "completed" | "stopped",
    how: { result?: string; error?: string },
  ): void {
    const now = this.#host.clock.now();
    const phases = live.run.phases.map((p) =>
      p.agents.some((a) => a.state === "running" || a.state === "queued" || a.state === "pending")
        ? phase(
            p.title,
            p.agents.map((a) =>
              a.state === "running" || a.state === "queued" || a.state === "pending"
                ? {
                    ...a,
                    state: "stopped" as const,
                    queuePosition: null,
                    activity: null,
                    endedAt: now,
                  }
                : a,
            ),
            p.declared,
          )
        : p,
    );
    const run: WorkflowRun = {
      ...live.run,
      status,
      phases,
      result: how.result ?? null,
      error: how.error ?? null,
      endedAt: now,
      // Round 8: an ended run is no longer paused.
      ...(live.run.paused === undefined ? {} : { paused: false }),
    };
    this.#live.get(session.id)?.delete(run.runId);
    session.emit("workflow.updated", { run });
  }
}

function counts(agents: readonly WorkflowAgent[]): WorkflowCounts {
  const out: WorkflowCounts = {
    pending: 0,
    queued: 0,
    running: 0,
    completed: 0,
    failed: 0,
    stopped: 0,
  };
  for (const a of agents) out[a.state] += 1;
  return out;
}

function phase(title: string | null, agents: WorkflowAgent[], isDeclared = true): WorkflowPhase {
  return { title, declared: isDeclared, counts: counts(agents), agents, hidden: 0 };
}

/** A phase `meta.phases` lists that no agent has reached yet. */
function declared(title: string): WorkflowPhase {
  return phase(title, []);
}

function agent(
  index: number,
  label: string,
  phaseTitle: string,
  fields: Partial<WorkflowAgent>,
): WorkflowAgent {
  return {
    index,
    label,
    phase: phaseTitle,
    state: "pending",
    agentId: null,
    sessionId: null,
    queuePosition: null,
    replayed: false,
    activity: null,
    result: null,
    error: null,
    startedAt: null,
    endedAt: null,
    ...fields,
  };
}

/** A reply streamed at once, then the turn's end. */
function replySteps(session: MockSession, speed: number, turnId: string, text: string): Step[] {
  const messageId = session.ids.fresh("message");
  return [
    {
      delay: scaledDelay(400, speed),
      run: () => {
        session.emit("message.started", { turnId, messageId });
        session.emit("message.delta", { turnId, messageId, text });
        session.emit("message.finished", {
          turnId,
          messageId,
          text,
          reasoning: null,
          toolCalls: [],
        });
      },
    },
    {
      delay: scaledDelay(60, speed),
      run: () => {
        const now = session.now();
        session.emit("turn.finished", {
          turnId,
          stopReason: "completed",
          finalText: text,
          error: null,
          durationMs: Math.max(0, now - (session.state.turn?.startedAt ?? now)),
        });
        session.emit("session.status", IDLE);
      },
    },
  ];
}
