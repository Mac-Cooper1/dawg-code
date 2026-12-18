/**
 * Asking for a job in a chat (Phase 6, milestone 15; the spec's "Jobs"). A dawg's sessions have
 * `CronCreate`, `CronList` and `CronDelete` of their own, in place of a coding session's, under the
 * same names:
 *
 * - `durable: false` is a coding session's scheduled prompt, for this chat only (../tools/schedule).
 * - `durable: true` asks for a job (./jobs.ts). Nothing is made by the call. The tool raises its own
 *   permission request (`SessionServices.askThePerson`) carrying the whole job
 *   (`PermissionRequest.dawgJob`): its schedule, its whole prompt with whatever hides or reorders
 *   text written out, and the name the dawg suggests. No rule, hook, mode, auto mode's check or
 *   "always" is asked, since the call needs no permission of the ordinary kind; nothing answers it
 *   but `permission.respond`, and where nobody can, it waits. What is kept is what the card showed,
 *   with the name the person left (`checkJobAnswer`, from the host, checks it first).
 * - **Only a turn the person typed in a chat asks.** The place a card needs (`JobPlace`) is set only
 *   in a dawg's chat, never in a run (a handoff's or one nobody watches) or a member session of a
 *   group chat; and a turn dawg-code started by itself in a chat (a scheduled prompt, a wake, a
 *   monitor's lines) is refused. So a job cannot renew itself, and a run cannot plant one.
 * - Not in plan mode, and not in `dontAsk`, where nothing waits.
 * - `job` changes what one of the dawg's jobs does (its prompt, schedule and name), on the same
 *   card. Pausing, a new schedule alone and deleting are the person's, in their own client:
 *   `CronDelete` refuses a job's id in words.
 */
import {
  checkDawgLine,
  DAWG_JOB_LIMITS,
  DAWG_PROPOSAL_LIMITS,
  DawgJobAnswerSchema,
  type DawgJobAsk,
  type PermissionMode,
  type PermissionResponse,
  visibleDawgText,
  visibleLine,
} from "@dawg/protocol";
import type { PermissionSubject } from "../contracts/permissions.ts";
import type {
  SessionStateBag,
  ToolContext,
  ToolDefinition,
  ToolOutput,
} from "../contracts/tools.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { CronError, dateTimeText, parseCron } from "../schedule/cron.ts";
import { stricterMode } from "../schedule/durable.ts";
import { scheduleRunnerOf } from "../schedule/runner.ts";
import { type PlannedRun, planFirstRun } from "../schedule/scheduler.ts";
import {
  type CronCreateInput,
  type CronDeleteInput,
  cronCreateTool,
  cronDeleteTool,
  cronListTool,
} from "../tools/schedule/index.ts";
import type { DawgJobs } from "./jobs.ts";
import { checkedJobName, type JobRecord, shownJob } from "./jobs.ts";
import { DawgError } from "./store.ts";
import { JOBS } from "./words.ts";

/** What a dawg's chat lends its job tools (./chats.ts). */
export interface JobHost {
  jobs: DawgJobs;
  /**
   * Cards of a dawg waiting on the person in this engine's open chats (its proposals and its jobs),
   * but the one of this call (`except`), which a restart may have brought back.
   */
  waiting(dawgId: string, except: { sessionId: string; toolCallId: string }): number;
}

/** A dawg's chat, to its job tools. */
export interface JobPlace extends JobHost {
  dawgId: string;
}

const PLACE_KEY = "dawgs.jobs";
/** Cards one dawg may have waiting at once, its proposals' with them. */
const WAITING = DAWG_PROPOSAL_LIMITS.waiting;

/** The chat's place; null in every other session, where no job is asked for. */
export function jobPlaceOf(state: SessionStateBag): JobPlace | null {
  return state.get<{ place: JobPlace | null }>(PLACE_KEY, () => ({ place: null })).place;
}

/** Set once by a dawg's chat as it opens (../runtime/session.ts), and by nothing else. */
export function setJobPlace(state: SessionStateBag, place: JobPlace): void {
  state.get<{ place: JobPlace | null }>(PLACE_KEY, () => ({ place: null })).place = place;
}

function text(value: string, isError = false): ToolOutput {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

const NONE: PermissionSubject = { kind: "none" };

/** The dawg's CronCreate: the coding one's input, a job's name, and the job it changes. */
export interface JobCreateInput extends CronCreateInput {
  name?: string;
  job?: string;
}

/** A name for a job the dawg gave none: the prompt's first words. */
function nameFrom(prompt: string): string {
  const first = prompt.trim().split(/\r?\n/, 1)[0] ?? "";
  const words = first.split(/\s+/).filter((word) => word !== "");
  let name = "";
  for (const word of words) {
    const next = name === "" ? word : `${name} ${word}`;
    if (next.length > 48) break;
    name = next;
  }
  return name === "" ? first.slice(0, 48) : name;
}

/** Why a job cannot be asked for in this turn of this session; null when it can. */
function notAsked(ctx: ToolContext): string | null {
  const place = jobPlaceOf(ctx.state);
  if (place === null || ctx.session.askThePerson === undefined) return JOBS.notHere;
  // A turn dawg-code started by itself: a scheduled prompt, a wake, a monitor's lines.
  if (scheduleRunnerOf(ctx.state)?.selfStartedTurn !== false) return JOBS.selfStarted;
  const mode = ctx.session.getMode();
  if (mode === "dontAsk") return JOBS.dontAsk;
  if (mode === "plan") return JOBS.plan;
  return null;
}

export const jobCreateTool: ToolDefinition<JobCreateInput> = {
  name: "CronCreate",
  description: JOBS.createTool,
  inputSchema: {
    type: "object",
    properties: {
      cron: { type: "string" },
      prompt: { type: "string" },
      recurring: { type: "boolean" },
      durable: { type: "boolean" },
      name: { type: "string", description: JOBS.createName },
      job: { type: "string", description: JOBS.createJob },
    },
    required: ["cron", "prompt"],
    additionalProperties: false,
  },
  readOnly: false,
  // Nothing of the ordinary kind: a scheduled prompt of this chat needs none, and the card a job
  // raises is the person's alone.
  permission: () => NONE,
  async execute(input, ctx) {
    if (input.durable !== true) {
      const { name: _name, job: _job, ...task } = input;
      return cronCreateTool.execute(task, ctx);
    }
    const refused = notAsked(ctx);
    if (refused !== null) return text(refused, true);
    const place = jobPlaceOf(ctx.state) as JobPlace;
    const ask = (ctx.session.askThePerson as NonNullable<typeof ctx.session.askThePerson>).bind(
      ctx.session,
    );
    const except = { sessionId: ctx.sessionId, toolCallId: ctx.toolCallId };
    const asked = await ask(
      async () => {
        const prepared = await jobAsk(place, input, ctx.session.getMode());
        if ("refused" in prepared) return prepared;
        const { by, replaces, schedule } = prepared;
        return {
          toolName: "CronCreate",
          input: { ...input },
          title:
            replaces === null
              ? JOBS.title(by.name, schedule)
              : JOBS.changeTitle(by.name, replaces.name),
          reason: JOBS.reason(by.name),
          dawgJob: prepared,
        };
      },
      () => (place.waiting(place.dawgId, except) >= WAITING ? JOBS.tooMany : null),
    );
    if ("refused" in asked) return text(asked.refused, true);
    const { response, request } = asked;
    const shown = request.dawgJob;
    if (shown === undefined) return text(JOBS.notHere, true);
    if (response.behavior === "deny") {
      const said = response.message?.trim() ?? "";
      // Milestone 14's: a client that is not the person's refused it, so they were not asked.
      if (response.unasked === true) return text(JOBS.unasked(said, shown.replaces !== null));
      return text(JOBS.saidNo(said));
    }
    try {
      const name = answeredName(shown, response);
      const made = await place.jobs.make(place.dawgId, {
        name,
        cron: shown.cron,
        prompt: shown.prompt,
        recurring: shown.recurring,
        // Review: the mode the card showed, or the chat's now when that is stricter: what the
        // person approved is never loosened, by a change of the job or of the chat meanwhile.
        mode: stricterMode(shown.mode, ctx.session.getMode()),
        sessionId: ctx.sessionId,
        // Second look: as the card showed it, so a job changed since is left as it is.
        replaces: shown.replaces,
      });
      return text(madeText(made, shown, place));
    } catch (error) {
      if (error instanceof DawgError) {
        const why = shown.replaces === null ? JOBS.notMade : JOBS.notChanged;
        return text(why(error.message), true);
      }
      throw error;
    }
  },
};

function madeText(made: JobRecord, shown: DawgJobAsk, place: JobPlace): string {
  const at = dateTimeText(made.nextFireAt, place.jobs.zone);
  return shown.replaces === null
    ? JOBS.made(made.job.name, made.id, made.humanSchedule, at)
    : JOBS.changed(made.job.name, made.id, made.humanSchedule, at);
}

/** The job as the card shows it, or why none is asked for. */
async function jobAsk(
  place: JobPlace,
  input: JobCreateInput,
  chatMode: PermissionMode,
): Promise<DawgJobAsk | { refused: string }> {
  let cron: ReturnType<typeof parseCron>;
  try {
    cron = parseCron(input.cron);
  } catch (error) {
    if (error instanceof CronError) return { refused: error.message };
    throw error;
  }
  const given = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (given === "") return { refused: JOBS.emptyPrompt };
  // Written out as the card shows it: that is what each run is given.
  const prompt = visibleDawgText(given);
  if (prompt.length > DAWG_JOB_LIMITS.promptCharacters) {
    return { refused: JOBS.promptTooLong(DAWG_JOB_LIMITS.promptCharacters) };
  }
  const { jobs } = place;
  let dawgName: string;
  try {
    dawgName = await jobs.dawgName(place.dawgId);
  } catch (error) {
    if (error instanceof DawgError) return { refused: error.message };
    throw error;
  }
  const { jobs: kept, problem } = await jobs.read(place.dawgId);
  let replaces: DawgJobAsk["replaces"] = null;
  if (input.job !== undefined) {
    // Review: a job that cannot be looked up cannot be changed. A new one is asked for all the
    // same, its card telling the person why it cannot be made yet.
    if (problem !== null) return { refused: JOBS.notWhileUnread(problem) };
    const found = kept.find((job) => job.id === input.job?.trim());
    if (found === undefined) return { refused: JOBS.noSuchJob(input.job) };
    replaces = shownJob(found);
  } else if (kept.length >= DAWG_JOB_LIMITS.jobs) {
    return { refused: JOBS.full(dawgName, DAWG_JOB_LIMITS.jobs) };
  }
  const recurring = input.recurring !== false;
  const now = jobs.now();
  const plan: PlannedRun = {
    id: replaces?.jobId ?? "00000000",
    cron,
    recurring,
    slot: null,
    nextFireAt: now,
    humanSchedule: "",
  };
  if (!planFirstRun(plan, now, jobs.zone)) return { refused: JOBS.neverRuns(cron.source) };
  const suggested = (input.name ?? "").trim() || nameFrom(given);
  const name = visibleDawgText(suggested, { oneLine: true });
  const writtenOut: DawgJobAsk["writtenOut"] = [];
  if (name !== suggested) writtenOut.push("name");
  if (prompt !== given) writtenOut.push("prompt");
  const checked = checkDawgLine(name, DAWG_JOB_LIMITS.nameCharacters);
  return {
    by: { dawgId: place.dawgId, name: visibleLine(dawgName, 64) },
    name,
    cron: cron.source,
    schedule: plan.humanSchedule,
    recurring,
    firstAt: plan.nextFireAt,
    prompt,
    // Review: a change keeps the stricter of the job's mode and the chat's; it never loosens it.
    mode: replaces === null ? chatMode : stricterMode(replaces.mode, chatMode),
    writtenOut,
    replaces,
    problems: {
      ...(checked.ok ? {} : { name: JOBS.nameProblem(checked.problem) }),
      ...(problem === null ? {} : { jobs: JOBS.unreadOnCard(problem) }),
    },
  };
}

/** The name the person left on the card, checked; the card's own when they gave none. */
function answeredName(shown: DawgJobAsk, response: PermissionResponse): string {
  if (response.behavior !== "allow" || response.updatedInput === undefined) {
    return checkedJobName(shown.name);
  }
  const parsed = DawgJobAnswerSchema.safeParse(response.updatedInput);
  if (!parsed.success) {
    // Anything but a name in the answer is not taken: the job is the one the card showed.
    const name = (response.updatedInput as { name?: unknown }).name;
    return checkedJobName(typeof name === "string" ? name : shown.name);
  }
  return checkedJobName(parsed.data.name);
}

/**
 * From the host, before a yes reaches the chat: a name it would refuse is refused here, at its
 * field, and the card stays open for another answer. Review: so is any yes while the dawg's jobs
 * file cannot be read, saying why.
 */
export async function checkJobAnswer(
  runtime: SessionRuntime,
  requestId: string,
  response: PermissionResponse,
  jobs: DawgJobs,
): Promise<void> {
  if (response.behavior !== "allow") return;
  const ask = runtime
    .pending()
    .find((pending) => pending.kind === "permission" && pending.request.requestId === requestId);
  if (ask?.kind !== "permission" || ask.request.dawgJob === undefined) return;
  answeredName(ask.request.dawgJob, response);
  const { problem } = await jobs.read(ask.request.dawgJob.by.dawgId);
  if (problem !== null) throw new DawgError("InvalidState", JOBS.unreadOnCard(problem));
}

/** The dawg's CronList: this chat's scheduled prompts, then its jobs. */
export const jobListTool: ToolDefinition<Record<string, never>> = {
  ...cronListTool,
  description: JOBS.listTool,
  async execute(input, ctx) {
    const listed = await cronListTool.execute(input, ctx);
    const place = jobPlaceOf(ctx.state);
    if (place === null || listed.isError === true) return listed;
    const { jobs, problem } = await place.jobs.read(place.dawgId);
    const own = listed.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    if (problem !== null) return text(`${own}\n${JOBS.jobsProblem(problem)}`);
    if (jobs.length === 0) return text(`${own}\n${JOBS.noJobs}`);
    const lines = jobs.map((job) =>
      JOBS.listedLine(
        job.id,
        job.job.name,
        job.humanSchedule,
        job.job.paused
          ? JOBS.pausedLine
          : JOBS.nextAt(dateTimeText(job.nextFireAt, place.jobs.zone)),
        visibleLine(job.prompt, 200),
      ),
    );
    return text(`${own}\n${JOBS.listed(lines)}`);
  },
};

/** The dawg's CronDelete: this chat's scheduled prompts; a job's id is refused in words. */
export const jobDeleteTool: ToolDefinition<CronDeleteInput> = {
  ...cronDeleteTool,
  description: JOBS.deleteTool,
  async execute(input, ctx) {
    const place = jobPlaceOf(ctx.state);
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (place !== null) {
      const { jobs } = await place.jobs.read(place.dawgId);
      if (jobs.some((job) => job.id === id)) return text(JOBS.notYours(id), true);
    }
    return cronDeleteTool.execute(input, ctx);
  },
};

/** A dawg's sessions have these in place of a coding session's, under the same names. */
export const JOB_TOOLS = [jobCreateTool, jobListTool, jobDeleteTool] as const;
