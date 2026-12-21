/**
 * Asking for a job that starts on an event (Phase 6, milestone 18), with the dawg's `CronCreate`
 * (./job-tool.ts): `folder`, `command`, or `pull_request` with `repository`, in place of `cron`. The
 * card, its rules and its answer are a job's: only a turn the person typed in a chat asks, nothing
 * but the person answers, and what is kept is what the card showed.
 *
 * Here the event is made whole for the card: a folder by its real path, the whole command, a
 * repository by its host, owner and name. A text that could not be shown as it is (a character that
 * hides or reorders text) is refused, since what runs must be what the person read.
 */
import {
  checkDawgLine,
  DAWG_JOB_LIMITS,
  DAWG_TRIGGER_LIMITS,
  type DawgJobAsk,
  DawgTriggerSchema,
  hiddenDawgCharacter,
  type PermissionMode,
  visibleDawgText,
  visibleLine,
} from "@dawg/protocol";
import { stricterMode } from "../schedule/durable.ts";
import type { StoredTriggerEvent } from "../schedule/durable-trigger.ts";
import { nameFrom } from "./job-name.ts";
import type { DawgJobs } from "./jobs.ts";
import { DawgError } from "./store.ts";
import type { TriggerPlace } from "./trigger-place.ts";
import { repositoryOf } from "./trigger-remote.ts";
import { type DawgTriggers, shownEvent } from "./triggers.ts";
import { JOBS, TRIGGERS } from "./words.ts";

/** What `CronCreate` takes in place of `cron`. */
export interface EventInput {
  folder?: string;
  command?: string;
  pull_request?: number;
  repository?: string;
}

/** What a call asks for: a schedule, an event, or (a job it changes) the event the job has. */
export type Asked =
  | { kind: "schedule" }
  | { kind: "event"; event: EventInput | null }
  | { refused: string };

const given = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

export function askedOf(
  input: EventInput & { cron?: string; recurring?: boolean; durable?: boolean; job?: string },
): Asked {
  const pull = input.pull_request !== undefined;
  if (!pull && given(input.repository)) return { refused: TRIGGERS.repositoryAlone };
  const ways = [given(input.cron), given(input.folder), given(input.command), pull];
  const count = ways.filter(Boolean).length;
  if (count > 1) return { refused: TRIGGERS.oneOnly };
  if (ways[0]) return { kind: "schedule" };
  // A change that names neither keeps what starts the job.
  if (count === 0 && !given(input.job)) return { refused: TRIGGERS.noCron };
  if (input.durable === false) return { refused: TRIGGERS.notDurable };
  if (input.recurring === false) return { refused: TRIGGERS.notOnce };
  if (pull && !given(input.repository)) return { refused: TRIGGERS.pullRequestAlone };
  return { kind: "event", event: count === 0 ? null : input };
}

/** The event as a trigger keeps it, or why it cannot be asked for, for the dawg. */
async function eventOf(
  place: TriggerPlace,
  input: EventInput,
): Promise<StoredTriggerEvent | { refused: string }> {
  if (given(input.folder)) {
    const found = await place.folderEvent(input.folder);
    if ("refused" in found) return found;
    const folder = place.folderPath(found.event);
    if (hiddenDawgCharacter(folder, { oneLine: true }) !== null) {
      return { refused: TRIGGERS.hiddenIn("folder") };
    }
    return found.event;
  }
  if (input.pull_request !== undefined) {
    const repo = await repositoryOf(place, input.repository ?? "");
    if ("refused" in repo) return repo;
    const event = { kind: "pull-request", ...repo, number: input.pull_request } as const;
    const checked = DawgTriggerSchema.safeParse(event);
    return checked.success ? event : { refused: TRIGGERS.noRemote(input.repository ?? "") };
  }
  const command = (input.command ?? "").trim();
  if (command === "") return { refused: TRIGGERS.commandEmpty };
  if (command.length > DAWG_TRIGGER_LIMITS.commandCharacters) {
    return { refused: TRIGGERS.commandTooLong(DAWG_TRIGGER_LIMITS.commandCharacters) };
  }
  const hidden = command
    .split("\n")
    .some((line) => hiddenDawgCharacter(line.replace(/\t/g, " "), { oneLine: true }) !== null);
  if (hidden) return { refused: TRIGGERS.hiddenIn("command") };
  const problem = place.commandProblem(command, true);
  return problem === null ? { kind: "command", command } : { refused: problem };
}

/** The job as the card shows it, its event in full, or why none is asked for. */
export async function triggerAsk(
  triggers: DawgTriggers,
  dawgId: string,
  input: { prompt: string; name?: string; job?: string; event: EventInput | null },
  chatMode: PermissionMode,
  known: Awaited<ReturnType<DawgJobs["read"]>>,
): Promise<DawgJobAsk | { refused: string }> {
  const asked = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (asked === "") return { refused: JOBS.emptyPrompt };
  const prompt = visibleDawgText(asked);
  if (prompt.length > DAWG_JOB_LIMITS.promptCharacters) {
    return { refused: JOBS.promptTooLong(DAWG_JOB_LIMITS.promptCharacters) };
  }
  let place: TriggerPlace;
  try {
    place = await triggers.place(dawgId);
  } catch (error) {
    if (error instanceof DawgError) return { refused: error.message };
    throw error;
  }
  const { name: dawgName } = place.record;
  let replaces: DawgJobAsk["replaces"] = null;
  let before: StoredTriggerEvent | null = null;
  if (input.job !== undefined) {
    if (known.problem !== null) return { refused: JOBS.notWhileUnread(known.problem) };
    const id = input.job.trim();
    const found = known.triggers.find((one) => one.id === id);
    if (found === undefined) {
      const timed = known.jobs.find((one) => one.id === id);
      return {
        refused:
          timed === undefined
            ? JOBS.noSuchJob(input.job)
            : input.event === null
              ? TRIGGERS.noCron
              : TRIGGERS.kindStays(timed.job.name),
      };
    }
    replaces = triggers.shown(dawgId, found);
    before = found.event;
  } else if (known.jobs.length + known.triggers.length >= DAWG_JOB_LIMITS.jobs) {
    return { refused: JOBS.full(dawgName, DAWG_JOB_LIMITS.jobs) };
  }
  const event = input.event === null ? before : await eventOf(place, input.event);
  if (event === null) return { refused: TRIGGERS.noCron };
  if ("refused" in event) return event;
  const suggested = (input.name ?? "").trim() || nameFrom(asked);
  const name = visibleDawgText(suggested, { oneLine: true });
  const checked = checkDawgLine(name, DAWG_JOB_LIMITS.nameCharacters);
  const writtenOut: DawgJobAsk["writtenOut"] = [];
  if (name !== suggested) writtenOut.push("name");
  if (prompt !== asked) writtenOut.push("prompt");
  const refused =
    known.problem === null ? await triggers.refusal(dawgId, event, replaces?.jobId ?? null) : null;
  return {
    by: { dawgId, name: visibleLine(dawgName, 64) },
    name,
    cron: "",
    schedule: triggers.words(event),
    recurring: true,
    firstAt: 0,
    prompt,
    mode: replaces === null ? chatMode : stricterMode(replaces.mode, chatMode),
    writtenOut,
    replaces,
    trigger: shownEvent(event, place.confinement.home),
    problems: {
      ...(checked.ok ? {} : { name: JOBS.nameProblem(checked.problem) }),
      ...(known.problem === null ? {} : { jobs: JOBS.unreadOnCard(known.problem) }),
      ...(refused === null ? {} : { trigger: refused }),
    },
  };
}
