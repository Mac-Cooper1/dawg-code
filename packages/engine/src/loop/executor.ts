/**
 * Runs the tool calls of one reply: permission, execution, results.
 *
 * For each call, in the model's order: a call the pipeline could not use gets its error as the
 * result and is not run. Otherwise the tool reports its permission subject, the permission engine
 * decides, and the call runs (allow), is refused (deny), or waits for the person (ask). Read-only
 * calls next to each other run at the same time; everything else runs alone, in order. Results
 * are appended to history in call order whatever order they finish in, and each is appended as
 * soon as every result before it is, so a crash loses as little as possible.
 *
 * Every call gets `tool.started`, any `tool.progress`, then exactly one `tool.finished`, also
 * when the turn is interrupted: a call still without a result then gets an "interrupted" one,
 * because chat templates require every call to have its result.
 */
import { isDeepStrictEqual } from "node:util";
import type {
  ContentPart,
  PermissionRequest,
  PermissionResponse,
  ToolDisplay,
  ToolOutcome,
  WorkflowPlan,
} from "@dawg/protocol";
import type { ToolCall, ToolResultMessage } from "../contracts/messages.ts";
import type {
  PermissionDecision,
  PermissionEngine,
  PermissionQuery,
  PermissionState,
} from "../contracts/permissions.ts";
import type { AnyTool, ToolContext, ToolOutput, ToolProbeContext } from "../contracts/tools.ts";
import type { AutoModeJudge, AutoVerdict } from "../permissions/auto/index.ts";
import { onlyThePerson } from "../permissions/dawgs.ts";
import { denialMessage, describePermissionRequest } from "../permissions/index.ts";
import { displayForPlan } from "../sandbox/session.ts";
import { type PreparedCall, validateToolInput } from "../toolcall/index.ts";
import type { Emit, IdKind, LoopLimits } from "./types.ts";

export interface ExecutorHost {
  readonly tools: ReadonlyMap<string, AnyTool>;
  readonly permissions: PermissionEngine;
  readonly limits: Pick<LoopLimits, "maxResultChars" | "resultPreviewChars">;
  readonly emit: Emit;
  now(): number;
  newId(kind: IdKind): string;
  /** The state decisions are made against, read fresh for every call (the mode can change). */
  permissionState(): PermissionState;
  probeContext(): ToolProbeContext;
  /** False when nobody can answer a permission prompt; an ask then becomes a deny. */
  canAskPermission(): boolean;
  /**
   * Raises a permission request and waits for the person's answer. Rejects when `signal` aborts;
   * the host then reports the request as cancelled.
   */
  askPermission(
    request: PermissionRequest,
    turnId: string,
    signal: AbortSignal,
  ): Promise<PermissionResponse>;
  /**
   * A permission request raised for this call before the session restarted, which the person
   * answers (or has answered) on the card brought back: their answer stands, whatever the rules
   * would decide now. Null when there is none (the usual case).
   */
  restoredPermission?(toolCallId: string): RestoredPermission | null;
  /** Saves "allow always" rules and applies them to the running session. Never throws. */
  allowAlways(rules: readonly string[]): Promise<void>;
  toolContext(call: { turnId: string; toolCallId: string; signal: AbortSignal }): ToolContext;
  /** Appends a result to history (and the transcript). */
  appendResult(
    message: ToolResultMessage,
    extras: {
      display?: ToolDisplay;
      durationMs?: number;
      /** Added (Phase 6, milestone 3, review): the call's input, as it ran. */
      input?: unknown;
    },
  ): Promise<void>;
  /** Saves an oversized result; returns the file's absolute path. */
  saveOutput(name: string, content: string): Promise<string>;
  /**
   * Makes note look-alikes harmless in text from outside the engine (`PromptAssembler.quote`).
   * Applied to every result before it enters history, so no output can pass for a note.
   */
  quote(text: string): string;
  /**
   * Checkpoints (Phase 4): told just before a call that changes files runs, with the files its
   * permission subject names, so their content can be saved first; and again once it has run,
   * whatever the outcome. Never throws. Absent: nothing is saved.
   */
  fileChanges?: {
    /** `signal` (round 8 review): the turn's, so an interrupt stops waiting on an editor. */
    before(turnId: string, paths: readonly string[], signal?: AbortSignal): Promise<void>;
    after(turnId: string, paths: readonly string[], signal?: AbortSignal): Promise<void>;
  };
  /**
   * PreToolUse hooks (Phase 4), before the permission check: they may decide the call, give it a
   * whole new input, or add context (the host keeps that for the next safe point). Absent: none.
   */
  preToolUse?(call: HookedCall, signal: AbortSignal): Promise<ToolHookVerdict>;
  /**
   * PostToolUse hooks, after a call that succeeded. What they say is the host's to keep. Since
   * round 7 follow-up, they may answer with a result the model gets instead of the tool's
   * (`updatedToolOutput`); null keeps the tool's.
   */
  postToolUse?(
    call: HookedCall & {
      content: ContentPart[];
      display: ToolDisplay | null;
      durationMs: number | null;
    },
    signal: AbortSignal,
  ): Promise<ContentPart[] | null>;
  /**
   * Added (Phase 4, hooks): PermissionRequest hooks, when the call would ask the person (or be
   * refused because nobody can answer): they may answer instead. Never when a rule decided.
   */
  permissionRequest?(
    call: HookedCall & { suggestions: readonly string[] },
    signal: AbortSignal,
  ): Promise<PermissionHookVerdict>;
  /**
   * Added (Phase 4, hooks): PostToolUseFailure hooks, after a call that ran and failed (not one
   * the person stopped). What they say is the host's to keep.
   */
  postToolUseFailure?(
    call: HookedCall & { error: string; isInterrupt: boolean; durationMs: number | null },
    signal: AbortSignal,
  ): Promise<void>;
  /**
   * Added (Phase 5, round 7): auto mode's judge. Asked about a call only the mode would have
   * asked about (`classifiable` decisions, which only auto mode makes), before PermissionRequest
   * hooks and the person; its allow runs the call, its ask goes on to them. Absent: never asked.
   */
  autoMode?: AutoModeJudge;
}

/**
 * What PermissionRequest hooks answered in the person's place: allow (with a new input, judged
 * again by deny and ask rules) or deny (with a message for the model), or nothing.
 */
export interface PermissionHookVerdict {
  behavior: "allow" | "deny" | null;
  updatedInput: Record<string, unknown> | null;
  message: string | null;
  /** Called once the allow stands: applies the hooks' permission updates. */
  accepted?: () => Promise<void>;
}

/** A call as hooks see it. */
export interface HookedCall {
  turnId: string;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

/**
 * What PreToolUse hooks decided (code.claude.com/docs/en/hooks, PreToolUse decision control):
 * deny wins over everything; allow skips the permission prompt but not deny rules; ask forces a
 * prompt, with the hook's reason shown in it.
 */
export interface ToolHookVerdict {
  decision: "allow" | "deny" | "ask" | null;
  reason: string | null;
  /** Replaces the whole input; permission rules are judged against it. */
  updatedInput: Record<string, unknown> | null;
}

export interface ExecutedCall {
  call: ToolCall;
  result: ToolResultMessage;
  outcome: ToolOutcome;
  display: ToolDisplay | null;
  /** Files a successful run reported reading or writing (absolute paths). */
  touched: { read: string[]; written: string[] };
  /** Null when the tool never ran. */
  durationMs: number | null;
}

export interface RestoredPermission {
  /** The rules "always allow" saves when the answer names none: the request's suggestions. */
  suggestions: readonly string[];
  /** Added in review (round 7): the workflow plan the card showed, which the answer approves. */
  workflow?: WorkflowPlan;
  /** Added in review (round 8): the card allowed the call once only (`onceOnly`). */
  onceOnly?: boolean;
  /** The person's answer. Rejects when `signal` aborts; the host then cancels the request. */
  wait(signal: AbortSignal): Promise<PermissionResponse>;
}

export interface BatchContext {
  turnId: string;
  /** The assistant message that made the calls. */
  messageId: string;
  signal: AbortSignal;
  /**
   * Calls whose `tool.started` went out before the session restarted (a turn carried on after
   * it waited on the person): they are not announced twice.
   */
  alreadyStarted?: ReadonlySet<string>;
}

interface Settled {
  content: ContentPart[];
  isError: boolean;
  outcome: ToolOutcome;
  display: ToolDisplay | null;
  touched: { read: string[]; written: string[] };
  durationMs: number | null;
}

/** Added (Phase 5, round 7): what auto mode's judge said about a call, for `tool.finished`. */
interface AutoModeMark {
  check: AutoVerdict | null;
}

const NOTHING_TOUCHED = { read: [], written: [] };

export async function executeToolCalls(
  calls: readonly PreparedCall[],
  batch: BatchContext,
  host: ExecutorHost,
): Promise<ExecutedCall[]> {
  const results: (ExecutedCall | undefined)[] = calls.map(() => undefined);
  const started = calls.map(() => false);
  let appended = 0;
  let appending: Promise<void> = Promise.resolve();

  // Appends every result that is ready and whose predecessors are all in; one writer at a time.
  const flush = (): Promise<void> => {
    appending = appending.then(async () => {
      while (appended < calls.length) {
        const done = results[appended];
        if (done === undefined) return;
        await host.appendResult(done.result, {
          ...(done.display === null ? {} : { display: done.display }),
          ...(done.durationMs === null ? {} : { durationMs: done.durationMs }),
          input: argumentsOf(done.call.arguments),
        });
        appended += 1;
      }
    });
    return appending;
  };

  const finish = (index: number, settled: Settled, mark?: AutoModeMark): void => {
    const prepared = calls[index] as PreparedCall;
    const call = prepared.call;
    const marked = settled.isError ? markAsError(settled.content) : settled.content;
    const content = marked.map((p) =>
      p.type === "text" ? { type: "text" as const, text: host.quote(p.text) } : p,
    );
    const result: ToolResultMessage = {
      role: "tool",
      toolCallId: call.id,
      toolName: call.name,
      content,
      isError: settled.isError,
    };
    results[index] = {
      call,
      result,
      outcome: settled.outcome,
      display: settled.display,
      touched: settled.touched,
      durationMs: settled.durationMs,
    };
    host.emit("tool.finished", {
      turnId: batch.turnId,
      toolCallId: call.id,
      toolName: call.name,
      outcome: settled.outcome,
      content,
      display: settled.display,
      durationMs: settled.durationMs,
      ...(mark?.check ? { autoMode: mark.check } : {}),
    });
  };

  const start = (index: number): void => {
    const prepared = calls[index] as PreparedCall;
    started[index] = true;
    if (batch.alreadyStarted?.has(prepared.call.id) === true) return;
    host.emit("tool.started", {
      turnId: batch.turnId,
      messageId: batch.messageId,
      toolCallId: prepared.call.id,
      toolName: prepared.call.name,
      input: inputOf(prepared),
    });
  };

  const runOne = async (index: number): Promise<void> => {
    start(index);
    const mark: AutoModeMark = { check: null };
    const settled = await settle(calls[index] as PreparedCall, batch, host, mark);
    finish(index, settled, mark);
    await flush();
  };

  let i = 0;
  while (i < calls.length && !batch.signal.aborted) {
    if (runsConcurrently(calls[i] as PreparedCall, host)) {
      let j = i;
      while (j < calls.length && runsConcurrently(calls[j] as PreparedCall, host)) j += 1;
      const group: Promise<void>[] = [];
      for (let k = i; k < j; k++) group.push(runOne(k));
      await Promise.all(group);
      i = j;
    } else {
      await runOne(i);
      i += 1;
    }
  }

  // Interrupted: every call still without a result gets one, so history stays valid.
  for (let k = 0; k < calls.length; k++) {
    if (results[k] !== undefined) continue;
    const ran = started[k] === true;
    if (!ran) start(k);
    finish(k, {
      content: [
        {
          type: "text",
          text: ran
            ? "Interrupted: the person stopped the turn before this call finished."
            : "Interrupted: the person stopped the turn before this call ran.",
        },
      ],
      isError: true,
      outcome: "interrupted",
      display: null,
      touched: NOTHING_TOUCHED,
      durationMs: null,
    });
  }
  await flush();
  return results as ExecutedCall[];
}

/** The reason a permission request gives when auto mode's judge sent the call to the person. */
function autoModeAskReason(check: AutoVerdict): string {
  return check.answered
    ? `Auto mode's safety check asks you to decide: ${check.reason}`
    : `${check.reason} Auto mode asks you instead.`;
}

/** Read-only calls that will actually run may share the stage with each other. */
function runsConcurrently(call: PreparedCall, host: ExecutorHost): boolean {
  if (call.status !== "ready") return false;
  return host.tools.get(call.tool.name)?.readOnly === true;
}

function inputOf(call: PreparedCall): Record<string, unknown> {
  if (call.status === "ready") return call.input;
  try {
    const parsed: unknown = JSON.parse(call.call.arguments);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // The pipeline always records an object; fall through to an empty one regardless.
  }
  return {};
}

function textResult(
  text: string,
  outcome: ToolOutcome,
  isError: boolean,
  durationMs: number | null = null,
): Settled {
  return {
    content: [{ type: "text", text }],
    isError,
    outcome,
    display: null,
    touched: NOTHING_TOUCHED,
    durationMs,
  };
}

const INTERRUPTED_WAITING =
  "Interrupted: the person stopped the turn while this call waited for permission.";

async function settle(
  prepared: PreparedCall,
  batch: BatchContext,
  host: ExecutorHost,
  mark: AutoModeMark = { check: null },
): Promise<Settled> {
  if (prepared.status !== "ready") return textResult(prepared.error, "invalid", true);
  const call = prepared.call;
  const listed = host.tools.get(prepared.tool.name);
  if (listed === undefined) {
    return textResult(`The tool ${call.name} is not available in this session.`, "invalid", true);
  }
  if (batch.signal.aborted) {
    return textResult(
      "Interrupted: the person stopped the turn before this call ran.",
      "interrupted",
      true,
    );
  }
  // A tool that stands for another (MCP's CallMcpTool) hands the call over: hooks, rules and the
  // run all see the real tool and its input.
  const target = listed.resolve?.(prepared.input, host.probeContext()) ?? {
    tool: listed,
    input: prepared.input,
  };
  if ("error" in target) return textResult(target.error, "invalid", true);
  const tool = target.tool;

  // Permission. An answer given on a card brought back after a restart stands as it is.
  let answer: PermissionResponse | null = null;
  let suggestions: readonly string[] = [];
  /** The input the call runs with: the model's, or the one a PreToolUse hook gave it. */
  let input = target.input;
  // Review (round 7): the workflow plan the check approved; the Workflow tool runs only that.
  let approvedWorkflow: WorkflowPlan | undefined;
  // Review (round 8): an "always" answer to a request allowed one at a time counts as once.
  let onceOnly = false;
  const restored = host.restoredPermission?.(call.id) ?? null;
  if (restored !== null) {
    suggestions = restored.suggestions;
    approvedWorkflow = restored.workflow;
    onceOnly = restored.onceOnly === true;
    try {
      answer = await restored.wait(batch.signal);
    } catch (error) {
      if (batch.signal.aborted) return textResult(INTERRUPTED_WAITING, "interrupted", true);
      return textResult(
        `Denied: the permission request failed (${errorMessage(error)}), so this call was not run.`,
        "denied",
        true,
      );
    }
  } else {
    let hook: ToolHookVerdict | null = null;
    if (host.preToolUse !== undefined) {
      hook = await host.preToolUse(
        { turnId: batch.turnId, toolCallId: call.id, toolName: tool.name, input },
        batch.signal,
      );
      if (batch.signal.aborted) {
        return textResult(
          "Interrupted: the person stopped the turn before this call ran.",
          "interrupted",
          true,
        );
      }
      if (hook.decision === "deny") {
        return textResult(
          `Denied: a PreToolUse hook blocked this ${tool.name} call${hook.reason === null ? "." : `: ${hook.reason}`}`,
          "denied",
          true,
        );
      }
      if (hook.updatedInput !== null) {
        const checked = validateToolInput(
          { name: tool.name, description: tool.description, parameters: tool.inputSchema },
          hook.updatedInput,
        );
        if (!checked.ok) {
          const issues = checked.issues
            .map((i) => (i.path === "" ? i.problem : `${i.path}: ${i.problem}`))
            .join("; ");
          return textResult(
            `Error: a PreToolUse hook changed this call's input to one ${tool.name} does not accept (${issues}), so it was not run.`,
            "error",
            true,
          );
        }
        input = checked.value;
      }
    }
    // Added (wrong paths): a call the tool can tell is a slip fails here, before anyone is asked
    // to allow it. Hooks hear of it as of any call that failed.
    const refusal = await refusalOf(tool, input, host);
    if (refusal !== null) {
      if (!batch.signal.aborted && host.postToolUseFailure !== undefined) {
        await host.postToolUseFailure(
          {
            turnId: batch.turnId,
            toolCallId: call.id,
            toolName: tool.name,
            input,
            error: refusal,
            isInterrupt: false,
            // The tool never ran.
            durationMs: null,
          },
          batch.signal,
        );
      }
      return textResult(refusal, "error", true);
    }
    const state = host.permissionState();
    let query: PermissionQuery;
    try {
      query = {
        toolName: tool.name,
        subject: tool.permission(input, host.probeContext()),
      };
    } catch (error) {
      return textResult(
        `Denied: the permission check for this call failed (${errorMessage(error)}), so it was not run.`,
        "denied",
        true,
      );
    }
    approvedWorkflow = workflowOf(query);
    let decision: PermissionDecision = host.permissions.decide(query, state);
    if (decision.behavior === "deny") return textResult(decision.message, "denied", true);
    // A hook's allow skips the prompt the mode would show, and only that one; its ask makes one.
    // Neither gets past a deny.
    if (
      hook?.decision === "allow" &&
      decision.behavior === "ask" &&
      onlyTheModeAsks(decision, query)
    ) {
      decision = { behavior: "allow", reason: decision.reason };
    } else if (hook?.decision === "ask" && decision.behavior === "allow") {
      decision = { behavior: "ask", reason: decision.reason, suggestions: [] };
    }
    // Auto mode (Phase 5, round 7): when only the mode would ask, its judge answers first. A
    // hook's ask still comes to the person.
    if (
      decision.behavior === "ask" &&
      decision.classifiable === true &&
      hook?.decision !== "ask" &&
      host.autoMode !== undefined
    ) {
      const check = await host.autoMode.judge(
        {
          toolCallId: call.id,
          toolName: tool.name,
          input,
          subject: query.subject,
          // Review (round 7): why the decision left it to the check, and where links lead.
          ...(decision.autoContext === undefined ? {} : { context: decision.autoContext }),
        },
        batch.signal,
      );
      if (batch.signal.aborted) {
        return textResult(
          "Interrupted: the person stopped the turn before this call ran.",
          "interrupted",
          true,
        );
      }
      // The mode or the rules may have changed while the check ran: its answer counts only if
      // the call would still go to it now.
      const now = host.permissions.decide(query, host.permissionState());
      if (now.behavior === "deny") return textResult(now.message, "denied", true);
      if (now.behavior === "allow") {
        decision = now;
      } else if (now.classifiable !== true) {
        decision = now;
      } else {
        mark.check = check;
        decision = check.decision === "allow" ? { behavior: "allow", reason: now.reason } : now;
      }
    }
    // PermissionRequest hooks answer a prompt that would be shown, before the person sees it.
    // Phase 6 (review): not one about a dawg's record, which only the person answers.
    if (
      decision.behavior === "ask" &&
      host.permissionRequest !== undefined &&
      !onlyThePerson(decision.reason)
    ) {
      const verdict = await host.permissionRequest(
        {
          turnId: batch.turnId,
          toolCallId: call.id,
          toolName: tool.name,
          input,
          suggestions: decision.suggestions,
        },
        batch.signal,
      );
      if (batch.signal.aborted) return textResult(INTERRUPTED_WAITING, "interrupted", true);
      if (verdict.behavior === "deny") {
        return textResult(
          `Denied: a PermissionRequest hook refused this ${tool.name} call${verdict.message === null ? "." : `: ${verdict.message}`}`,
          "denied",
          true,
        );
      }
      if (verdict.behavior === "allow") {
        let allowed = true;
        if (verdict.updatedInput !== null) {
          const checked = validateToolInput(
            { name: tool.name, description: tool.description, parameters: tool.inputSchema },
            verdict.updatedInput,
          );
          if (!checked.ok) {
            const issues = checked.issues
              .map((i) => (i.path === "" ? i.problem : `${i.path}: ${i.problem}`))
              .join("; ");
            return textResult(
              `Error: a PermissionRequest hook changed this call's input to one ${tool.name} does not accept (${issues}), so it was not run.`,
              "error",
              true,
            );
          }
          // "The modified input is re-evaluated against deny and ask rules."
          try {
            query = {
              toolName: tool.name,
              subject: tool.permission(checked.value, host.probeContext()),
            };
          } catch (error) {
            return textResult(
              `Denied: the permission check for this call failed (${errorMessage(error)}), so it was not run.`,
              "denied",
              true,
            );
          }
          input = checked.value;
          approvedWorkflow = workflowOf(query);
          const again = host.permissions.decide(query, host.permissionState());
          if (again.behavior === "deny") return textResult(again.message, "denied", true);
          if (again.behavior === "ask" && askedByRule(again.reason)) {
            // An ask rule names the new input: the person decides, as for any call it names.
            decision = again;
            allowed = false;
          }
        }
        if (allowed) {
          await verdict.accepted?.();
          decision = { behavior: "allow", reason: decision.reason };
        }
      }
    }
    if (decision.behavior === "ask") {
      const wording = { cwd: state.cwd, homeDir: state.homeDir };
      if (!host.canAskPermission()) {
        if (mark.check !== null) {
          return textResult(
            `Denied: auto mode's safety check did not allow this call on its own (${mark.check.reason.replace(/\.$/, "")}), and no one can approve it in this session. Use an approach that is already allowed, or stop and explain what you need.`,
            "denied",
            true,
          );
        }
        return textResult(
          denialMessage(query, decision.reason, { ...wording, dontAsk: true }),
          "denied",
          true,
        );
      }
      const described = describePermissionRequest(query, decision, wording);
      const request: PermissionRequest = {
        requestId: host.newId("request"),
        toolCallId: call.id,
        toolName: tool.name,
        input,
        title: described.title,
        // An ask from a hook shows the hook's reason ("For ask, shown to the user").
        reason:
          hook?.decision === "ask" && hook.reason !== null
            ? `A PreToolUse hook asks you to confirm: ${hook.reason}`
            : mark.check !== null
              ? // Review (round 7): dawg's own reason first, then the check's.
                `${described.reason} ${autoModeAskReason(mark.check)}`
              : described.reason,
        suggestions: decision.suggestions,
      };
      // Added (Phase 5, round 7): why auto mode's judge sent this call to the person.
      if (mark.check !== null) request.autoMode = mark.check;
      // Added (Phase 4, sandbox): where a shell command would run, for the card to say.
      const sandbox =
        query.subject.kind === "command"
          ? displayForPlan(query.subject.sandbox ?? null)
          : undefined;
      if (sandbox !== undefined) request.sandbox = sandbox;
      // Added (Phase 5, round 7): a workflow's plan and script, for the person to read first.
      if (query.subject.kind === "other" && query.subject.workflow !== undefined) {
        request.workflow = query.subject.workflow;
      }
      if (
        (query.subject.kind === "other" && query.subject.onceOnly === true) ||
        onlyThePerson(decision.reason)
      ) {
        request.onceOnly = true;
        onceOnly = true;
      }
      suggestions = decision.suggestions;
      try {
        answer = await host.askPermission(request, batch.turnId, batch.signal);
      } catch (error) {
        if (batch.signal.aborted) return textResult(INTERRUPTED_WAITING, "interrupted", true);
        return textResult(
          `Denied: the permission request failed (${errorMessage(error)}), so this call was not run.`,
          "denied",
          true,
        );
      }
    }
  }
  if (answer !== null) {
    if (answer.behavior === "deny") {
      const said = answer.message?.trim() ?? "";
      return textResult(
        `Denied: the person did not allow this ${tool.name} call.${said === "" ? "" : ` They said: ${said}`} Do not try it again unchanged; adjust your approach or ask what they would prefer.`,
        "denied",
        true,
      );
    }
    // Added (Phase 5, round 7): an answer may change the input (the library API's `canUseTool`).
    // It is checked as a PermissionRequest hook's is: the tool's schema, then the deny rules.
    if (answer.updatedInput !== undefined) {
      const checked = validateToolInput(
        { name: tool.name, description: tool.description, parameters: tool.inputSchema },
        answer.updatedInput,
      );
      if (!checked.ok) {
        const issues = checked.issues
          .map((i) => (i.path === "" ? i.problem : `${i.path}: ${i.problem}`))
          .join("; ");
        return textResult(
          `Error: the answer to the permission request changed this call's input to one ${tool.name} does not accept (${issues}), so it was not run.`,
          "error",
          true,
        );
      }
      let changed: PermissionQuery;
      try {
        changed = {
          toolName: tool.name,
          subject: tool.permission(checked.value, host.probeContext()),
        };
      } catch (error) {
        return textResult(
          `Denied: the permission check for this call failed (${errorMessage(error)}), so it was not run.`,
          "denied",
          true,
        );
      }
      const now = host.permissionState();
      const again = host.permissions.decide(changed, now);
      if (again.behavior === "deny") return textResult(again.message, "denied", true);
      input = checked.value;
      approvedWorkflow = workflowOf(changed);
      // Round 7 (review): dawg would ask about the new input itself (a protected path, an ask
      // rule, a folder outside the working ones), so it is asked about as it will run. An answer
      // that changes it once more is refused rather than asked about again.
      if (again.behavior === "ask") {
        const wording = { cwd: now.cwd, homeDir: now.homeDir };
        if (!host.canAskPermission()) {
          return textResult(
            denialMessage(changed, again.reason, { ...wording, dontAsk: true }),
            "denied",
            true,
          );
        }
        const described = describePermissionRequest(changed, again, wording);
        const request: PermissionRequest = {
          requestId: host.newId("request"),
          toolCallId: call.id,
          toolName: tool.name,
          input,
          title: described.title,
          reason: described.reason,
          suggestions: again.suggestions,
        };
        const sandbox =
          changed.subject.kind === "command"
            ? displayForPlan(changed.subject.sandbox ?? null)
            : undefined;
        if (sandbox !== undefined) request.sandbox = sandbox;
        if (changed.subject.kind === "other" && changed.subject.workflow !== undefined) {
          request.workflow = changed.subject.workflow;
        }
        if (
          (changed.subject.kind === "other" && changed.subject.onceOnly === true) ||
          onlyThePerson(again.reason)
        ) {
          request.onceOnly = true;
          onceOnly = true;
        }
        let second: PermissionResponse;
        try {
          second = await host.askPermission(request, batch.turnId, batch.signal);
        } catch (error) {
          if (batch.signal.aborted) return textResult(INTERRUPTED_WAITING, "interrupted", true);
          return textResult(
            `Denied: the permission request failed (${errorMessage(error)}), so this call was not run.`,
            "denied",
            true,
          );
        }
        if (second.behavior === "deny") {
          const said = second.message?.trim() ?? "";
          return textResult(
            `Denied: the person did not allow this ${tool.name} call.${said === "" ? "" : ` They said: ${said}`} Do not try it again unchanged; adjust your approach or ask what they would prefer.`,
            "denied",
            true,
          );
        }
        if (second.updatedInput !== undefined && !isDeepStrictEqual(second.updatedInput, input)) {
          return textResult(
            `Denied: the answer to the permission request changed this call's input again, so it was not run.`,
            "denied",
            true,
          );
        }
        // Rules to keep come from the answer about what runs.
        answer = second;
        suggestions = again.suggestions;
      }
    }
    if (answer.scope === "always" && !onceOnly) {
      const rules = answer.rules ?? suggestions;
      if (rules.length > 0) await host.allowAlways(rules);
    }
  }

  // Execution.
  if (batch.signal.aborted) {
    return textResult(
      "Interrupted: the person stopped the turn before this call ran.",
      "interrupted",
      true,
    );
  }
  // The files a call changes are saved before it runs (checkpoints).
  const changing = host.fileChanges === undefined ? [] : editedPaths(tool, input, host);
  if (changing.length > 0) await host.fileChanges?.before(batch.turnId, changing, batch.signal);
  const startedAt = host.now();
  let output: ToolOutput;
  try {
    const context = host.toolContext({
      turnId: batch.turnId,
      toolCallId: call.id,
      signal: batch.signal,
    });
    output = await tool.execute(
      input,
      approvedWorkflow === undefined ? context : { ...context, approvedWorkflow },
    );
  } catch (error) {
    if (changing.length > 0) await host.fileChanges?.after(batch.turnId, changing, batch.signal);
    const durationMs = Math.max(0, host.now() - startedAt);
    if (batch.signal.aborted) {
      return textResult(
        "Interrupted: the person stopped the turn before this call finished.",
        "interrupted",
        true,
        durationMs,
      );
    }
    const failed = `Error: ${tool.name} failed: ${errorMessage(error)}`;
    if (host.postToolUseFailure !== undefined) {
      await host.postToolUseFailure(
        {
          turnId: batch.turnId,
          toolCallId: call.id,
          toolName: tool.name,
          input,
          error: failed,
          // It reached the engine as an abort rather than as an error the tool reported.
          isInterrupt: error instanceof Error && error.name === "AbortError",
          durationMs,
        },
        batch.signal,
      );
    }
    return textResult(failed, "error", true, durationMs);
  }
  if (changing.length > 0) await host.fileChanges?.after(batch.turnId, changing, batch.signal);
  const durationMs = Math.max(0, host.now() - startedAt);
  const isError = output.isError === true;
  let content = await spillIfLarge(output.content, call, host);
  let display = output.display ?? null;
  // PostToolUseFailure runs after calls that failed, unless the person stopped the turn.
  if (isError && !batch.signal.aborted && host.postToolUseFailure !== undefined) {
    await host.postToolUseFailure(
      {
        turnId: batch.turnId,
        toolCallId: call.id,
        toolName: tool.name,
        input,
        error: failureText(content, display),
        isInterrupt: false,
        durationMs,
      },
      batch.signal,
    );
  }
  // PostToolUse runs after calls that succeeded, before the model sees the result.
  if (!isError && !batch.signal.aborted && host.postToolUse !== undefined) {
    const replaced = await host.postToolUse(
      {
        turnId: batch.turnId,
        toolCallId: call.id,
        toolName: tool.name,
        input,
        content,
        display,
        durationMs,
      },
      batch.signal,
    );
    // A hook's `updatedToolOutput` is the result, bounded as any is. The tool's own display
    // (a command's output, a diff) goes with the output it showed, so the transcript shows the
    // replacement alone.
    if (replaced !== null) {
      content = await spillIfLarge(replaced, call, host);
      display = null;
    }
  }
  return {
    content,
    isError,
    // A tool that stops on the interrupt reports it in its own result (the output so far).
    outcome: isError ? (batch.signal.aborted ? "interrupted" : "error") : "success",
    display,
    touched: isError
      ? NOTHING_TOUCHED
      : { read: output.touched?.read ?? [], written: output.touched?.written ?? [] },
    durationMs,
  };
}

/** What the tool says against running this call at all (`ToolDefinition.refuse`), or null. */
async function refusalOf(
  tool: AnyTool,
  input: Record<string, unknown>,
  host: ExecutorHost,
): Promise<string | null> {
  if (tool.refuse === undefined) return null;
  try {
    return await tool.refuse(input, host.probeContext());
  } catch {
    return null;
  }
}

/** The files a call that can change things says it will change; none for anything else. */
function editedPaths(
  tool: AnyTool,
  input: Record<string, unknown>,
  host: ExecutorHost,
): readonly string[] {
  if (tool.readOnly) return [];
  try {
    const subject = tool.permission(input, host.probeContext());
    return subject.kind === "edit" ? subject.paths : [];
  } catch {
    return [];
  }
}

/** The workflow plan a permission query carries, if any. */
function workflowOf(query: PermissionQuery): WorkflowPlan | undefined {
  return query.subject.kind === "other" ? query.subject.workflow : undefined;
}

/**
 * Added (round 7 follow-up): whether a PreToolUse hook's allow may answer this ask. The hooks
 * reference: allow skips the prompt "except for actions no mode auto-approves", and "deny and ask
 * rules are still evaluated regardless of what the hook returns". So only an ask the mode alone
 * makes (as auto mode's `classifiable` test reads it); an ask rule, a protected path, a write
 * outside the working directories, a critical removal, a command that cannot be analysed, a
 * failed check and a retry outside the sandbox still go to the person.
 */
function onlyTheModeAsks(decision: PermissionDecision, query: PermissionQuery): boolean {
  let reason = decision.reason;
  while (reason.type === "command_part") reason = reason.reason;
  if (reason.type !== "mode") return false;
  const subject = query.subject;
  return !(
    subject.kind === "command" &&
    subject.sandbox?.run === "outside" &&
    subject.sandbox.why === "retry"
  );
}

/** Whether an ask came from an ask rule (directly or for one part of a command). */
function askedByRule(reason: PermissionDecision["reason"]): boolean {
  if (reason.type === "rule") return reason.list === "ask";
  if (reason.type === "command_part") return askedByRule(reason.reason);
  return false;
}

/**
 * A failed call's `error` for PostToolUseFailure: the text the model gets, except that a shell
 * command's starts with `Exit code N` and then its output, as hook scripts key on that line.
 */
function failureText(content: readonly ContentPart[], display: ToolDisplay | null): string {
  const text = content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
  if (display?.kind === "command" && display.exitCode !== null && display.exitCode !== 0) {
    const output = (display.output ?? "").trim();
    return output === ""
      ? `Exit code ${display.exitCode}`
      : `Exit code ${display.exitCode}\n${output}`;
  }
  return text;
}

/**
 * The chat format has no error flag on tool results, so an error result must say so in its own
 * words. Results that already open with a clear marker are left alone.
 */
function markAsError(content: ContentPart[]): ContentPart[] {
  const index = content.findIndex((p) => p.type === "text");
  const first = content[index];
  if (first === undefined || first.type !== "text") {
    return [{ type: "text", text: "Error: the call failed." }, ...content];
  }
  if (/^\s*(error|denied|interrupted)\b/i.test(first.text)) return content;
  const out = content.slice();
  out[index] = { type: "text", text: `Error: ${first.text}` };
  return out;
}

/** Replaces text too long to give the model whole by a preview and the path of the full text. */
async function spillIfLarge(
  content: ContentPart[],
  call: ToolCall,
  host: ExecutorHost,
): Promise<ContentPart[]> {
  const texts = content.filter(
    (p): p is Extract<ContentPart, { type: "text" }> => p.type === "text",
  );
  const full = texts.map((p) => p.text).join("\n");
  if (full.length <= host.limits.maxResultChars) return content;
  const preview = full.slice(0, host.limits.resultPreviewChars);
  const size = full.length.toLocaleString("en-US");
  let tail: string;
  try {
    const file = await host.saveOutput(`${call.name}-${call.id}.txt`, full);
    tail = `[The full result is ${size} characters long, too long to show here. It was saved to ${file}. Read it in parts with Read (offset and limit), or search it with Grep.]`;
  } catch (error) {
    tail = `[The full result is ${size} characters long, too long to show here, and could not be saved (${errorMessage(error)}). Narrow the request to get a shorter result.]`;
  }
  const images = content.filter((p) => p.type !== "text");
  return [{ type: "text", text: `${preview}\n\n${tail}` }, ...images];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A call's arguments as an object, or null when they are not one. */
function argumentsOf(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
