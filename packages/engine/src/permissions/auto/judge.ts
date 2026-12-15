/**
 * Auto mode's judge as the turn loop sees it: one call in, allow or ask out. The session builds
 * one from its side client, its settings and its events (runtime/session.ts); the executor asks
 * it about calls only the mode would have asked about (`PermissionDecision.classifiable`).
 *
 * Before any request it checks what auto mode stands on: the sandbox must be on and working.
 * Without it, it asks the person and sends nothing.
 */
import type { ModelUsage } from "../../contracts/model.ts";
import type { AutoModeCallContext, PermissionSubject } from "../../contracts/permissions.ts";
import type { TimeLimit } from "../../model/deadline.ts";
import { type AutoVerdict, type ClassifierTarget, classify } from "./classifier.ts";
import type { AutoModeLists } from "./defaults.ts";
import { type EventView, personMessages, recentCalls, sessionEdits } from "./input.ts";
import type { MemoryFileView } from "./memory.ts";
import { INPUT_LIMITS } from "./prompt.ts";

/** A call to judge. */
export interface JudgedCall {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  subject: PermissionSubject;
  /** Added in review (round 7): what the decision found about the call (`autoContext`). */
  context?: AutoModeCallContext;
  /**
   * Round 9 review: what the person typed that started this call and is not in the session's
   * events yet (a skill's `!` command run from `/name args`): read as the person's latest words.
   */
  typed?: string;
}

export interface AutoModeJudge {
  /** Never throws; every failure is an ask. */
  judge(call: JudgedCall, signal: AbortSignal): Promise<AutoVerdict>;
}

export interface AutoModeJudgeOptions {
  /** Where the classifier's request goes; null when no model can take it. */
  target(): ClassifierTarget | null;
  /** The lists, with the person's settings spliced in (`resolveAutoModeLists`). */
  lists(): AutoModeLists;
  /** Null while the sandbox is on and working; otherwise why not, for the person. */
  sandboxProblem(): string | null;
  /** Events holding the person's messages: the session's, or its top session's for a subagent. */
  personEvents(): readonly EventView[];
  /** Events holding the agent's own calls. */
  ownEvents(): readonly EventView[];
  cwd(): string;
  /** A subagent's type, when a subagent makes the calls. */
  agent?: string;
  /**
   * Round 9: the session's memory files (CLAUDE.md), the person's first (`memoryFilesForCheck`).
   * They can only turn the check's allow into an ask (./memory.ts).
   */
  memory?(): readonly MemoryFileView[];
  onUsage?(usage: ModelUsage): void;
  timeoutMs?: number;
  /** Phase 6, milestone 10: see `ClassifyOptions.limit`. */
  limit?: TimeLimit;
}

export function autoModeJudge(options: AutoModeJudgeOptions): AutoModeJudge {
  return {
    async judge(call, signal) {
      const problem = options.sandboxProblem();
      if (problem !== null) {
        return { decision: "ask", reason: problem, answered: false };
      }
      const subject = call.subject;
      const cwd = options.cwd();
      const own = options.ownEvents();
      const person = options.personEvents();
      // Review (round 7): a workflow by name, path or resume shows only its name in the input;
      // the check reads the script the call would start.
      const plan = subject.kind === "other" ? subject.workflow : undefined;
      // Review (round 7): a command can run what the session's edits made, so it is judged
      // knowing which files those were.
      const edits =
        subject.kind === "command" ? sessionEdits(own === person ? [own] : [own, person], cwd) : [];
      return classify({
        target: options.target(),
        lists: options.lists(),
        input: {
          personMessages:
            call.typed === undefined
              ? personMessages(person)
              : [...personMessages(person), call.typed],
          recentCalls: recentCalls(own, INPUT_LIMITS.recentCalls, call.toolCallId),
          action: { tool: call.toolName, input: call.input },
          cwd,
          ...(subject.kind === "command"
            ? { runs: subject.sandbox?.run === "inside" ? "sandbox" : "outside the sandbox" }
            : {}),
          ...(options.agent === undefined ? {} : { agent: options.agent }),
          ...(call.context === undefined
            ? {}
            : {
                why: call.context.why,
                links: call.context.links,
                ...(call.context.projectWrote === undefined
                  ? {}
                  : { projectWrote: { ...call.context.projectWrote } }),
              }),
          ...(plan === undefined
            ? {}
            : {
                workflow: {
                  name: plan.name,
                  description: plan.description,
                  source: plan.source,
                  // F4 review, finding 3: a plugin's script is not the person's own.
                  ...(plan.plugin === undefined ? {} : { plugin: plan.plugin }),
                  path: plan.path,
                  script: plan.script,
                  resumeFrom: plan.resumeFrom,
                },
              }),
          ...(edits.length === 0 ? {} : { sessionEdits: edits }),
        },
        signal,
        ...(options.memory === undefined ? {} : { memory: options.memory() }),
        ...(options.onUsage === undefined ? {} : { onUsage: options.onUsage }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      });
    },
  };
}
