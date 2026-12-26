/**
 * Events: notifications from the engine to the client. The notification's method is the event
 * name and its params are the payload. Every payload carries `seq` and `time`, and a `sessionId`,
 * but for the roster's events (Phase 6, dawgs.ts), which belong to a dawg and carry its `dawgId`:
 * `isSessionEvent` tells the two apart.
 *
 * Ordering rules a client can rely on are listed in this package's README.
 */
import { z } from "zod";
import * as autoMode from "./auto-mode.ts";
import {
  BackgroundTaskSchema,
  CompatSourceSchema,
  ContentPartSchema,
  EffortSchema,
  ErrorInfoSchema,
  ModelInfoSchema,
  PermissionModeSchema,
  PermissionRequestSchema,
  PermissionResponseSchema,
  PlanResponseSchema,
  PromptSchema,
  QuestionResponseSchema,
  QuestionSchema,
  QueuePositionSchema,
  SessionIdSchema,
  SessionStatusSchema,
  StopReasonSchema,
  TaskItemSchema,
  TimestampSchema,
  ToolDisplaySchema,
  ToolProgressSchema,
  UsageSchema,
} from "./common.ts";
import * as groupFields from "./dawg-group-fields.ts";
import * as groups from "./dawg-groups.ts";
import * as handoffs from "./dawg-handoffs.ts";
import * as dawgJobs from "./dawg-jobs.ts";
import * as dawgMemory from "./dawg-memory.ts";
import * as dawgRuns from "./dawg-runs.ts";
import * as dawgs from "./dawgs.ts";
import * as elicitation from "./elicitation.ts";
import * as library from "./library.ts";
import * as presentation from "./presentation.ts";
import * as preview from "./preview.ts";
import * as pullRequests from "./pull-requests.ts";
import * as schedules from "./schedules.ts";
import * as structured from "./structured-output.ts";
import * as subagents from "./subagents.ts";
import * as workflowCommands from "./workflow-commands.ts";
import * as workflows from "./workflows.ts";

const IdSchema = z.string().min(1);

/** Fields every event of a session carries. */
export const EventBaseSchema = z.object({
  sessionId: SessionIdSchema,
  /** Starts at 1 for a session's first event and grows by one per event, across resumes. */
  seq: z.number().int().positive(),
  /** When the engine emitted the event. */
  time: TimestampSchema,
});
export type EventBase = z.infer<typeof EventBaseSchema>;

// ---------------------------------------------------------------------------------------------
// Requests waiting on the person. Shared by the events that raise them and session snapshots.
// ---------------------------------------------------------------------------------------------

export const PermissionAskSchema = z.object({
  turnId: IdSchema,
  request: PermissionRequestSchema,
});

export const QuestionAskSchema = z.object({
  turnId: IdSchema,
  requestId: IdSchema,
  toolCallId: IdSchema,
  questions: z.array(QuestionSchema).min(1),
  /**
   * Added (Phase 6, milestone 7): a group chat's member asks, in the group chat, under its name
   * (dawg-group-fields.ts). Only the person answers.
   */
  askedBy: handoffs.DawgLabelSchema.optional(),
});

export const PlanAskSchema = z.object({
  turnId: IdSchema,
  requestId: IdSchema,
  toolCallId: IdSchema,
  /** The plan, in Markdown. */
  plan: z.string(),
  /** Where the plan document was saved (absolute), when it was. */
  planPath: z.string().nullable(),
  /**
   * The mode the session was in before plan mode. Approving returns to it unless the answer names
   * another mode ("default" stands in when that mode is no longer allowed, so this is always the
   * mode an approval without `mode` leads to). Null in plans stored before engines reported it.
   */
  modeBeforePlan: PermissionModeSchema.nullable().default(null),
  /** Added (Phase 6, milestone 7): a group chat's member proposes it, in the group chat. */
  askedBy: handoffs.DawgLabelSchema.optional(),
});

/** A permission, question, plan or MCP elicitation request that has not been answered yet. */
export const PendingRequestSchema = z.discriminatedUnion("kind", [
  PermissionAskSchema.extend({ kind: z.literal("permission") }),
  QuestionAskSchema.extend({ kind: z.literal("question") }),
  PlanAskSchema.extend({ kind: z.literal("plan") }),
  elicitation.ElicitationAskSchema.extend({ kind: z.literal("elicitation") }),
]);
export type PendingRequest = z.infer<typeof PendingRequestSchema>;

// ---------------------------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------------------------

export const SessionStatusEventSchema = EventBaseSchema.extend({
  status: SessionStatusSchema,
  /** What the session waits on when `status` is "waiting"; otherwise null. */
  waitingOn: z.enum(["permission", "question", "plan", "elicitation"]).nullable(),
  /**
   * A short line for the sidebar, for example "Waiting for the model". An idle session may have
   * one too, for what the engine does meanwhile: it is no error, and the person can send.
   */
  message: z.string().nullable(),
  /**
   * Set while the turn waits for its model, which is busy with other sessions' requests: 1 means
   * it is next. `status` is then "working". The engine sends a new event when the position moves.
   */
  queuePosition: QueuePositionSchema,
});

/**
 * Added: the session was deleted. Its last event: the session is closed on every connection that
 * had it open, and its stored events are gone, so this event is never replayed.
 */
export const SessionDeletedEventSchema = EventBaseSchema.extend({});

/** Added: the session's settings, sent whole whenever one of them changes. */
export const SessionUpdatedEventSchema = EventBaseSchema.extend({
  title: z.string().nullable(),
  mode: PermissionModeSchema,
  model: z.string().nullable(),
  modelInfo: ModelInfoSchema.nullable(),
  effort: EffortSchema.nullable(),
  archived: z.boolean(),
  additionalDirectories: z.array(z.string()),
  /**
   * Which fields changed, for example ["mode"]. Known values: title, mode, model, effort,
   * archived, additionalDirectories. Plain strings so a newer engine can add fields.
   */
  changed: z.array(z.string()),
});

/** Added: a turn began. Carries the person's message, so a transcript rebuilds from events. */
export const TurnStartedEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  prompt: PromptSchema,
  /** Set when a slash command started the turn; `prompt` then holds the command as typed. */
  command: z.object({ name: z.string(), args: z.string() }).nullable(),
  /**
   * Added (Phase 5, round 6): set when the engine started the turn by itself, for a scheduled
   * prompt, a loop or a monitor's output, so it is never shown as typed (schedules.ts).
   */
  origin: schedules.TurnOriginSchema.optional(),
  /**
   * Added (Phase 5, round 7 review): true when the engine started the turn to say that
   * background work it ran has ended (a background agent, a workflow run). Its prompt is dawg's
   * words, not the person's: auto mode's safety check does not read it as theirs.
   */
  wake: z.boolean().optional(),
  /**
   * Added (Phase 6, milestone 6): set on a run's turn, which nobody typed: why it started and who
   * sent it (dawg-handoffs.ts). Its prompt is another dawg's words, never the person's.
   */
  dawgRun: handoffs.DawgRunSchema.optional(),
  /**
   * Added (Phase 6, milestone 14): with `wake`, the teammate whose report woke the turn: a dawg's
   * handoff that did not wait has ended, and its report is the note before the prompt. The prompt
   * is dawg-code's words, never the person's.
   */
  dawgWake: handoffs.DawgLabelSchema.optional(),
  /**
   * Added (Phase 6, milestone 7): in a member session, its turn in a group chat, whose prompt is
   * dawg-code's labelled lines; in the group chat, a turn the person started with Continue
   * (dawg-group-fields.ts). Never read as the person's words but for the person's own lines.
   */
  group: groupFields.TurnGroupSchema.optional(),
});

/** Added: a turn ended. The last event of the turn. */
export const TurnFinishedEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  stopReason: StopReasonSchema,
  /** Text of the turn's last assistant message, if it had any. */
  finalText: z.string().nullable(),
  /** Set when `stopReason` is "error". */
  error: ErrorInfoSchema.nullable(),
  durationMs: z.number().nonnegative(),
  /**
   * Added (Phase 5, round 7 follow-up): in a session opened with `outputFormat`, the turn's
   * structured answer, or why there is none (structured-output.ts). Absent in other sessions.
   */
  structuredOutput: structured.TurnStructuredOutputSchema.optional(),
  /** Added (Phase 6, milestone 7): in a group chat, how the rounds ended (dawg-group-fields.ts). */
  group: groupFields.DawgGroupEndSchema.optional(),
});

export const MessageStartedEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  messageId: IdSchema,
  /**
   * Added (Phase 6, milestone 7): in a group chat, the member whose message it is, and its member
   * session (dawg-group-fields.ts). Absent for the model's own messages.
   */
  dawg: groupFields.MessageDawgSchema.optional(),
});

export const MessageDeltaEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  messageId: IdSchema,
  /** Text to append to the message. */
  text: z.string(),
  /** Added (Phase 5, round 8): a piece of a tool call's input, when the client asked (library.ts). */
  toolInput: library.ToolInputDeltaSchema.optional(),
});

export const MessageFinishedEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  messageId: IdSchema,
  /** The whole text of the message. Replaces whatever the deltas built. */
  text: z.string(),
  /** The whole reasoning of the message, or null when there was none. */
  reasoning: z.string().nullable(),
  /** Tool calls the message made, in the order the model emitted them. */
  toolCalls: z.array(z.object({ toolCallId: IdSchema, toolName: z.string() })),
});

export const ReasoningDeltaEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  messageId: IdSchema,
  text: z.string(),
});

export const ToolStartedEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  /** The assistant message that made the call. */
  messageId: IdSchema,
  toolCallId: IdSchema,
  toolName: z.string(),
  /** The arguments after parsing and repair. An empty object when they could not be repaired. */
  input: z.record(z.string(), z.unknown()),
});

export const ToolProgressEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  toolCallId: IdSchema,
  progress: ToolProgressSchema,
});

export const ToolOutcomeSchema = z.enum([
  "success",
  /** The tool ran and reported a failure the model can act on. */
  "error",
  /** Permission was refused, by a rule, the mode or the person. */
  "denied",
  /** The arguments failed validation; the tool did not run. */
  "invalid",
  /** The turn was interrupted before the call finished. */
  "interrupted",
]);
export type ToolOutcome = z.infer<typeof ToolOutcomeSchema>;

export const ToolFinishedEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  toolCallId: IdSchema,
  toolName: z.string(),
  outcome: ToolOutcomeSchema,
  /** What the model was given as the result. */
  content: z.array(ContentPartSchema),
  /** A structured view, such as the diff an edit made. */
  display: ToolDisplaySchema.nullable(),
  /** Null when the tool never ran. */
  durationMs: z.number().nonnegative().nullable(),
  /**
   * Added (Phase 5, round 7): set in auto mode when the call went through its safety check:
   * "allow" when the check let it run, "ask" when it sent it to the person or, where nobody can
   * answer, it was refused for that (auto-mode.ts).
   */
  autoMode: autoMode.AutoModeCheckSchema.optional(),
});

export const PermissionRequestedEventSchema = EventBaseSchema.extend(PermissionAskSchema.shape);

export const QuestionAskedEventSchema = EventBaseSchema.extend(QuestionAskSchema.shape);

export const PlanProposedEventSchema = EventBaseSchema.extend(PlanAskSchema.shape);

const ResolutionOutcomeSchema = z.enum([
  "answered",
  /** The turn ended (interrupt or error) before an answer came. */
  "cancelled",
]);

/** Added: a pending permission, question or plan request is no longer pending. */
export const RequestResolvedEventSchema = z.discriminatedUnion("kind", [
  EventBaseSchema.extend({
    kind: z.literal("permission"),
    turnId: IdSchema,
    requestId: IdSchema,
    outcome: ResolutionOutcomeSchema,
    /** The answer given; null when cancelled. */
    response: PermissionResponseSchema.nullable(),
  }),
  EventBaseSchema.extend({
    kind: z.literal("question"),
    turnId: IdSchema,
    requestId: IdSchema,
    outcome: ResolutionOutcomeSchema,
    response: QuestionResponseSchema.nullable(),
  }),
  EventBaseSchema.extend({
    kind: z.literal("plan"),
    turnId: IdSchema,
    requestId: IdSchema,
    outcome: ResolutionOutcomeSchema,
    response: PlanResponseSchema.nullable(),
  }),
  EventBaseSchema.extend({
    kind: z.literal("elicitation"),
    turnId: IdSchema,
    requestId: IdSchema,
    outcome: ResolutionOutcomeSchema,
    response: elicitation.ElicitationResponseSchema.nullable(),
  }),
]);

export const TasksUpdatedEventSchema = EventBaseSchema.extend({
  /** The whole task list. */
  tasks: z.array(TaskItemSchema),
});

/**
 * Added: a background command started or ended (or was stopped). Carries the whole task, so the
 * latest event for a `taskId` is its state. Output is read with `background.output`.
 */
export const BackgroundUpdatedEventSchema = EventBaseSchema.extend({
  task: BackgroundTaskSchema,
});

export const UsageUpdatedEventSchema = EventBaseSchema.extend({
  usage: UsageSchema,
});

export const PromptProgressEventSchema = EventBaseSchema.extend({
  turnId: IdSchema,
  /** Prompt tokens in this request. */
  total: z.number().int().nonnegative(),
  /** Of those, tokens reused from the cache. */
  cached: z.number().int().nonnegative(),
  /** Of those, tokens read so far, including cached ones. Reaches `total` when reading is done. */
  processed: z.number().int().nonnegative(),
});

export const CompactionStartedEventSchema = EventBaseSchema.extend({
  compactionId: IdSchema,
  /** "auto" at the context threshold, "manual" from `/compact`. */
  trigger: z.enum(["auto", "manual"]),
  /** The turn it runs in, or null when it runs between turns. */
  turnId: IdSchema.nullable(),
  contextUsed: z.number().int().nonnegative(),
  contextWindow: z.number().int().nonnegative(),
  /** The focus given to `/compact`, if any. */
  focus: z.string().nullable(),
});

export const CompactionFinishedEventSchema = EventBaseSchema.extend({
  compactionId: IdSchema,
  outcome: z.enum(["completed", "failed", "interrupted"]),
  /** The summary that replaced the history. Null unless completed. */
  summary: z.string().nullable(),
  contextBefore: z.number().int().nonnegative(),
  /** Null unless completed. */
  contextAfter: z.number().int().nonnegative().nullable(),
  error: ErrorInfoSchema.nullable(),
});

/**
 * A hook ran (Phase 4): one handler for one event, with what came of it. Shown in the
 * transcript where it ran.
 */
export const HookRanEventSchema = EventBaseSchema.extend({
  /** The turn it ran in, or null (session start and end). */
  turnId: IdSchema.nullable(),
  /** The tool call it ran for (PreToolUse, PostToolUse), or null. */
  toolCallId: IdSchema.nullable(),
  hook: z.object({
    /** The documented event name: "PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop"... */
    event: z.string().min(1),
    /** As written in the settings file; null when the hook has none. */
    matcher: z.string().nullable(),
    /** The handler type, "command" in this phase. */
    type: z.string().min(1),
    /** What it runs, as written. */
    command: z.string(),
    source: CompatSourceSchema,
  }),
  /** blocked: it stopped the action (exit 2, or a deny or block decision). */
  outcome: z.enum(["success", "blocked", "error", "timeout"]),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  /** What it decided about a tool call or a prompt, when it decided. */
  decision: z.enum(["allow", "deny", "ask", "block"]).nullable(),
  /** Its message for the person or the model (the reason it gave, stderr on a block), cut short. */
  message: z.string().nullable(),
});

/**
 * Hooks were held back because they wait for the person's consent (Phase 4, project trust). Sent
 * once per session for each state of the definitions, so it is a quiet notice, not an alarm: the
 * person can review them (`project.inspect`, `project.trust`).
 */
export const HookSkippedEventSchema = EventBaseSchema.extend({
  /** The turn they would have run in, or null (session start and end). */
  turnId: IdSchema.nullable(),
  /** The project whose setup holds them, for `project.inspect`. Null for only the person's own files. */
  projectDir: z.string().nullable(),
  /** The settings files whose hooks were held back. */
  sources: z.array(CompatSourceSchema),
});

export const ErrorEventSchema = EventBaseSchema.extend({
  /** The turn it happened in, or null. */
  turnId: IdSchema.nullable(),
  error: ErrorInfoSchema,
});

// ---------------------------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------------------------

/** Every event, by name. The runtime source of truth for event payloads. */
export const events = {
  "session.status": SessionStatusEventSchema,
  "session.updated": SessionUpdatedEventSchema,
  "session.deleted": SessionDeletedEventSchema,
  "turn.started": TurnStartedEventSchema,
  "turn.finished": TurnFinishedEventSchema,
  "message.started": MessageStartedEventSchema,
  "message.delta": MessageDeltaEventSchema,
  "message.finished": MessageFinishedEventSchema,
  "reasoning.delta": ReasoningDeltaEventSchema,
  "tool.started": ToolStartedEventSchema,
  "tool.progress": ToolProgressEventSchema,
  "tool.finished": ToolFinishedEventSchema,
  "permission.requested": PermissionRequestedEventSchema,
  "question.asked": QuestionAskedEventSchema,
  "plan.proposed": PlanProposedEventSchema,
  "request.resolved": RequestResolvedEventSchema,
  "elicitation.requested": elicitation.ElicitationRequestedEventSchema,
  "tasks.updated": TasksUpdatedEventSchema,
  "background.updated": BackgroundUpdatedEventSchema,
  "schedules.updated": schedules.SchedulesUpdatedEventSchema,
  "subagent.updated": subagents.SubagentUpdatedEventSchema,
  "workflow.updated": workflows.WorkflowUpdatedEventSchema,
  "workflowCommands.updated": workflowCommands.WorkflowCommandsUpdatedEventSchema,
  "hook.ran": HookRanEventSchema,
  "hook.skipped": HookSkippedEventSchema,
  "usage.updated": UsageUpdatedEventSchema,
  "prompt.progress": PromptProgressEventSchema,
  "compaction.started": CompactionStartedEventSchema,
  "compaction.finished": CompactionFinishedEventSchema,
  "statusLine.updated": presentation.StatusLineUpdatedEventSchema,
  "pullRequest.updated": pullRequests.PullRequestUpdatedEventSchema,
  // Round 9: the engine asks the app to act on a session's preview page (preview.ts).
  "preview.requested": preview.PreviewRequestedEventSchema,
  // Phase 6: the roster's events, of no session, only after `dawg.watch` (dawgs.ts).
  "dawg.updated": dawgs.DawgUpdatedEventSchema,
  "dawg.removed": dawgs.DawgRemovedEventSchema,
  // Phase 6, milestone 5: what a chat remembered, in its transcript; and, to the roster's
  // watchers, that a dawg's memory changed (dawg-memory.ts).
  "memory.changed": dawgMemory.MemoryChangedEventSchema,
  "dawg.memoryChanged": dawgMemory.DawgMemoryChangedEventSchema,
  // Phase 6, milestone 7: the group chats on the roster, after `dawg.watch` (dawg-groups.ts).
  "dawg.group.updated": groups.DawgGroupUpdatedEventSchema,
  "dawg.group.removed": groups.DawgGroupRemovedEventSchema,
  // Phase 6, milestone 12: a run of a dawg's, to its watchers (dawg-runs.ts).
  "dawg.run.updated": dawgRuns.DawgRunUpdatedEventSchema,
  // Phase 6, milestone 15: a dawg's jobs changed, to its watchers (dawg-jobs.ts).
  "dawg.jobsChanged": dawgJobs.DawgJobsChangedEventSchema,
  error: ErrorEventSchema,
} as const satisfies Record<string, z.ZodType>;

export type EventName = keyof typeof events;
export const EVENT_NAMES = Object.keys(events) as EventName[];

/** Event name to payload, as received (after parsing). */
export type EventMap = { [E in EventName]: z.output<(typeof events)[E]> };
/** Event name to payload, as an engine builds it before sending. */
export type EventInputMap = { [E in EventName]: z.input<(typeof events)[E]> };

export type EventPayload<E extends EventName> = EventMap[E];
export type EventPayloadInput<E extends EventName> = EventInputMap[E];

/** One event with its name: the shape a reducer switches on. */
export type EngineEvent = { [E in EventName]: { event: E; payload: EventMap[E] } }[EventName];
export type EngineEventInput = {
  [E in EventName]: { event: E; payload: EventInputMap[E] };
}[EventName];

export function isEventName(name: string): name is EventName {
  return Object.hasOwn(events, name);
}

/**
 * Phase 6: the events of a session, told from the roster's by what their payloads carry, so code
 * that reads a `sessionId` must ask `isSessionEvent` first or it does not compile.
 */
export type SessionEventName = {
  [E in EventName]: EventMap[E] extends EventBase ? E : never;
}[EventName];
export type SessionEvent = Extract<EngineEvent, { event: SessionEventName }>;

/** Phase 6: the events that belong to a dawg. Sent only to a connection that asked for them. */
export type RosterEventName = Exclude<EventName, SessionEventName>;
export type RosterEvent = Extract<EngineEvent, { event: RosterEventName }>;

/** An entry for each, so one added to the registry without its line here does not compile. */
const ROSTER_EVENTS: Readonly<Record<RosterEventName, true>> = {
  "dawg.updated": true,
  "dawg.removed": true,
  "dawg.memoryChanged": true,
  "dawg.group.updated": true,
  "dawg.group.removed": true,
  "dawg.run.updated": true,
  "dawg.jobsChanged": true,
};
export const ROSTER_EVENT_NAMES = Object.keys(ROSTER_EVENTS) as RosterEventName[];

export function isRosterEventName(name: string): name is RosterEventName {
  return Object.hasOwn(ROSTER_EVENTS, name);
}

/** Whether an event belongs to a session, and so carries its `sessionId`. */
export function isSessionEvent(event: EngineEvent): event is SessionEvent {
  return !isRosterEventName(event.event);
}

export type EventParseResult =
  | { ok: true; event: EngineEvent }
  | { ok: false; reason: "unknown"; name: string }
  | { ok: false; reason: "invalid"; name: EventName; error: z.ZodError };

/**
 * Validates an event payload by name. Unknown names are reported, not thrown, so a client can
 * ignore events a newer engine added.
 */
export function parseEvent(name: string, payload: unknown): EventParseResult {
  if (!isEventName(name)) return { ok: false, reason: "unknown", name };
  const parsed = events[name].safeParse(payload);
  if (!parsed.success) return { ok: false, reason: "invalid", name, error: parsed.error };
  return { ok: true, event: { event: name, payload: parsed.data } as EngineEvent };
}

/**
 * A stored or replayed event: `{ event, payload }`. Parsing drops events whose names this version
 * does not know, and fails on known events with bad payloads. A roster event is in no session's
 * log, so one found there is dropped as well.
 */
export const ReplayedEventsSchema = z
  .array(z.object({ event: z.string(), payload: z.unknown() }))
  .transform((items, ctx): SessionEvent[] => {
    const out: SessionEvent[] = [];
    items.forEach((item, index) => {
      if (isRosterEventName(item.event)) return;
      const parsed = parseEvent(item.event, item.payload);
      if (parsed.ok) {
        if (isSessionEvent(parsed.event)) out.push(parsed.event);
      } else if (parsed.reason === "invalid") {
        for (const issue of parsed.error.issues) {
          ctx.issues.push({
            code: "custom",
            message: issue.message,
            path: [index, "payload", ...issue.path],
            input: item.payload,
          });
        }
      }
    });
    return out;
  });
