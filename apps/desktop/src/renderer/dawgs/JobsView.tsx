/**
 * A dawg's Jobs view (Phase 6, milestone 15; the approved design's `start=jobs`): what it does on a
 * schedule, each job a card with its name, its schedule in words beside its cron, what it runs,
 * when it runs next, how its last run went, the mode it runs in, and where the person approved it.
 *
 * - The person pauses, resumes, runs now, changes the schedule of and deletes a job here. Nothing
 *   here makes a job or changes what one does: that is asked for in a chat, on a card.
 * - "Change the schedule" changes only when: a day of the week (or every day) and a time, or the
 *   five fields of a cron that is not one day at one time. A refusal stands under the field.
 * - A job's name and prompt are a dawg's words the person approved: shown written out.
 * - Milestone 18: a job that starts on an event has its event where the schedule is, with the whole
 *   command when it keeps one running; whether it is watching, and why not; and when it last started a
 *   run by itself. There is no editor for the event: asking again in a chat changes it.
 */
import {
  type Dawg,
  type DawgJob,
  type DawgRunInfo,
  visibleDawgText,
  visibleText,
} from "@dawg/protocol";
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { run as runTask } from "../app/run.ts";
import { MODE_INFO } from "../lib/modes.ts";
import { isInLine } from "../state/dawg-jobs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, ConfirmDialog, Icon } from "../ui/index.ts";
import activity from "./Activity.module.css";
import { markOf } from "./ActivityView.tsx";
import styles from "./Jobs.module.css";
import { jobIcon } from "./job-event.tsx";
import {
  atPhrase,
  capitalised,
  clockText,
  cronOf,
  type DayAndTime,
  dayAndTime,
  EDITOR_DAYS,
  fiveFields,
  type JobDay,
  jobName,
  onDay,
  parseTime,
  whenText,
} from "./job-schedule.ts";
import { JOB_WORDS } from "./job-words.ts";
import { OUTCOME_WORDS, STATUS_WORDS } from "./report-words.ts";
import { timeOf, whenOf } from "./run-format.ts";

const NO_JOBS: readonly DawgJob[] = Object.freeze([]);

export function JobsView(props: { dawg: Dawg }) {
  const { dawg } = props;
  const { id, name } = dawg;
  const actions = useActions();
  const entry = useAppStore((state) => state.dawgs.jobs.dawgs[id]);
  const pauseAll = useAppStore((state) => state.dawgs.activity.pauseAll === true);
  const onBattery = useAppStore((state) => state.dawgs.activity.onBattery);
  const headingId = useId();
  const jobs = entry?.jobs ?? NO_JOBS;
  return (
    <div className={styles.page}>
      <section className={styles.jobs} aria-labelledby={headingId}>
        <header className={styles.head}>
          <h2 id={headingId} className={styles.title} tabIndex={-1}>
            {JOB_WORDS.heading(name)}
          </h2>
          <p className={styles.lead}>{JOB_WORDS.lead(name)}</p>
        </header>
        {entry?.problem != null && (
          <p className={styles.problem} role="alert">
            <Icon name="alert" size={14} className={styles.problemIcon ?? ""} />
            <span>{visibleText(entry.problem)}</span>
          </p>
        )}
        {entry === undefined || (entry.phase === "loading" && jobs.length === 0) ? (
          <p className={styles.quiet} role="status">
            {JOB_WORDS.reading}
          </p>
        ) : entry.phase === "failed" ? (
          <div className={styles.failed}>
            <p role="alert">{`${JOB_WORDS.notRead} ${entry.error ?? ""}`.trim()}</p>
            <Button size="sm" onClick={() => runTask(actions.readDawgJobs(id))}>
              {JOB_WORDS.again}
            </Button>
          </div>
        ) : jobs.length === 0 ? (
          <p className={styles.quiet}>{JOB_WORDS.none(name)}</p>
        ) : (
          jobs.map((job) => (
            <JobCard
              key={job.id}
              dawg={dawg}
              job={job}
              held={{ pauseAll, onBattery }}
              headingId={headingId}
            />
          ))
        )}
      </section>
    </div>
  );
}

/** What holds every dawg's jobs back: "Pause all", or (milestone 16) the Mac's battery. */
interface HeldBack {
  pauseAll: boolean;
  onBattery: boolean;
}

/** When the job runs next, as Next says it. */
function nextWords(job: DawgJob, dawg: Dawg, held: HeldBack, now: number): string {
  if (job.paused) return JOB_WORDS.notWhilePaused;
  const when = whenText(job.nextAt, now);
  if (held.pauseAll) return JOB_WORDS.onceAllResumed(when);
  if (dawg.paused) return JOB_WORDS.onceResumed(when, dawg.name);
  if (held.onBattery) return JOB_WORDS.oncePluggedIn(when);
  return when;
}

/** Milestone 18: whether one that starts on an event watches for it now. */
function watchingWords(job: DawgJob, dawg: Dawg, held: HeldBack): string {
  if (job.paused) return JOB_WORDS.notWhilePaused;
  if (held.pauseAll) return JOB_WORDS.onlyAllResumed;
  if (dawg.paused) return JOB_WORDS.onlyResumed(dawg.name);
  if (held.onBattery) return JOB_WORDS.onlyPluggedIn;
  return job.trigger?.watching === true ? JOB_WORDS.watches : JOB_WORDS.watchesNot;
}

/** How its last run went, as Last says it. */
function lastWords(run: DawgRunInfo, askedNow: boolean, now: number): string {
  switch (run.status) {
    case "queued":
      return askedNow
        ? JOB_WORDS.askedNow(timeOf(run.sentAt))
        : JOB_WORDS.inLineSince(timeOf(run.sentAt));
    case "working":
    case "waiting":
      return `${STATUS_WORDS[run.status]}, ${whenText(whenOf(run), now)}`;
    case "ended":
      return `${OUTCOME_WORDS[run.report?.outcome ?? "finished"]}, ${whenText(whenOf(run), now)}`;
  }
}

function JobCard(props: { dawg: Dawg; job: DawgJob; held: HeldBack; headingId: string }) {
  const { dawg, job, held } = props;
  const actions = useActions();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [running, setRunning] = useState(false);
  const [pausing, setPausing] = useState(false);
  const askedNow = useAppStore((state) =>
    job.lastRun === null ? false : state.dawgs.jobs.askedNow[job.lastRun.runId] === true,
  );
  const isMain = useAppStore((state) =>
    job.madeIn === null
      ? false
      : state.dawgs.mainChats[dawg.id] === job.madeIn.sessionId ||
        (state.dawgs.chats[dawg.id] ?? []).some(
          (chat) => chat.id === job.madeIn?.sessionId && chat.dawg?.main === true,
        ),
  );
  const nameId = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  const now = Date.now();
  const name = jobName(job.name);
  const inLine = isInLine(job);
  const last = job.lastRun;

  const runNow = async () => {
    setRunning(true);
    try {
      await actions.runJob(dawg.id, job.id);
    } finally {
      setRunning(false);
    }
  };
  const flipPaused = async () => {
    setPausing(true);
    try {
      await actions.setJobPaused(dawg.id, job.id, !job.paused);
    } finally {
      setPausing(false);
    }
  };
  const remove = async () => {
    // Deleted, its card goes: the view's heading takes focus.
    if (await actions.deleteJob(dawg.id, job.id)) {
      document.getElementById(props.headingId)?.focus();
    }
  };
  const closeEditor = () => {
    setEditing(false);
    // Back to the button that opened it.
    requestAnimationFrame(() => editButton.current?.focus());
  };

  const madeIn = job.madeIn;
  const chat =
    madeIn === null
      ? null
      : isMain
        ? JOB_WORDS.inMainChat
        : madeIn.title !== null && madeIn.title.trim() !== ""
          ? JOB_WORDS.inChat(visibleDawgText(madeIn.title, { oneLine: true }))
          : JOB_WORDS.inAChat;
  const day = onDay(job.createdAt, now);
  const made = chat === null ? JOB_WORDS.approvedNoChat(day) : JOB_WORDS.approved(day, chat);
  const { trigger } = job;

  return (
    <article
      className={styles.job}
      aria-labelledby={nameId}
      data-paused={job.paused ? "true" : undefined}
    >
      <div className={styles.top}>
        <span className={styles.icon} aria-hidden="true">
          <Icon name={jobIcon(trigger?.event)} size={16} />
        </span>
        <div className={styles.what}>
          <h3 className={styles.name}>
            <span id={nameId}>{name}</span>
            {job.paused && <span className={styles.tag}>{JOB_WORDS.paused}</span>}
          </h3>
          <p className={styles.when}>
            {capitalised(visibleText(job.schedule))}
            {job.cron !== "" && <span className={styles.cron}>{visibleText(job.cron)}</span>}
          </p>
        </div>
        <div className={styles.buttons}>
          <Button
            size="sm"
            icon="play"
            disabled={inLine || running}
            onClick={() => runTask(runNow())}
          >
            {inLine ? JOB_WORDS.inLine : JOB_WORDS.runNow}
          </Button>
          <Button
            size="sm"
            icon={job.paused ? "play" : "pause"}
            disabled={pausing}
            onClick={() => runTask(flipPaused())}
          >
            {job.paused ? JOB_WORDS.resume : JOB_WORDS.pause}
          </Button>
          {trigger === undefined && (
            <Button
              ref={editButton}
              size="sm"
              aria-expanded={editing}
              onClick={() => (editing ? closeEditor() : setEditing(true))}
            >
              {JOB_WORDS.changeSchedule}
            </Button>
          )}
          <Button size="sm" variant="danger" onClick={() => setDeleting(true)}>
            {JOB_WORDS.delete}
          </Button>
        </div>
      </div>
      {editing && <ScheduleEditor dawg={dawg} job={job} onDone={closeEditor} />}
      {trigger?.event.kind === "command" && (
        <Prompt
          prompt={visibleText(trigger.event.command)}
          more={JOB_WORDS.showCommand}
          label={JOB_WORDS.eventIs.command}
          code
        />
      )}
      <Prompt prompt={visibleText(job.prompt)} more={JOB_WORDS.showPrompt} />
      <dl className={styles.facts}>
        {trigger === undefined ? (
          <div className={styles.fact}>
            <dt>{JOB_WORDS.next}</dt>
            <dd>{nextWords(job, dawg, held, now)}</dd>
          </div>
        ) : (
          <>
            <div className={styles.fact}>
              <dt>{JOB_WORDS.watching}</dt>
              <dd>{watchingWords(job, dawg, held)}</dd>
            </div>
            <div className={styles.fact}>
              <dt>{JOB_WORDS.lastEvent}</dt>
              <dd>
                {trigger.lastFiredAt === null
                  ? JOB_WORDS.noEventYet
                  : whenText(trigger.lastFiredAt, now)}
              </dd>
            </div>
          </>
        )}
        <div className={styles.fact}>
          <dt>{JOB_WORDS.last}</dt>
          <dd>
            {last === null ? (
              JOB_WORDS.notRunYet
            ) : (
              <>
                <span className={activity.mark} data-mark={markOf(last)} aria-hidden="true" />
                <span>{lastWords(last, askedNow, now)}</span>
                {last.status !== "queued" && (
                  <button
                    type="button"
                    className={styles.link}
                    onClick={() => actions.openJobRun(dawg.id, last)}
                  >
                    {last.status === "ended" ? JOB_WORDS.openReport : JOB_WORDS.openRun}
                  </button>
                )}
              </>
            )}
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>{JOB_WORDS.mode}</dt>
          <dd>{MODE_INFO[job.mode].label}</dd>
        </div>
      </dl>
      {job.caughtUp !== null && (
        <p className={styles.caught}>
          <Icon name="clock" size={14} className={styles.caughtIcon ?? ""} />
          <span>{JOB_WORDS.caughtUp(job.caughtUp.missed, atPhrase(job.caughtUp.at, now))}</span>
        </p>
      )}
      {/* Paused too: something its command started may still run (the engine says nothing else then). */}
      {trigger != null && trigger.why !== null && (
        <p className={trigger.watching ? styles.caught : styles.trouble}>
          <Icon name="alert" size={14} className={styles.caughtIcon ?? ""} />
          <span>{visibleText(trigger.why)}</span>
        </p>
      )}
      {trigger != null && trigger.held !== null && (
        <p className={styles.caught}>
          <Icon name="clock" size={14} className={styles.caughtIcon ?? ""} />
          <span>{JOB_WORDS.held(visibleText(trigger.held))}</span>
        </p>
      )}
      <p className={styles.made}>
        {trigger === undefined
          ? made
          : [
              made,
              JOB_WORDS.changeEvent(dawg.name),
              ...(trigger.event.kind === "folder" ? [JOB_WORDS.notSeenClosed] : []),
            ].join(" ")}
      </p>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={JOB_WORDS.deleteTitle(name)}
        confirmLabel={JOB_WORDS.deleteConfirm}
        destructive
        onConfirm={() => runTask(remove())}
      >
        <p>{JOB_WORDS.deleteText}</p>
      </ConfirmDialog>
    </article>
  );
}

/**
 * The prompt, two lines of it until the person asks for the rest. Milestone 18: or a watch command,
 * the same way, as code.
 */
function Prompt(props: { prompt: string; more: string; label?: string; code?: boolean }) {
  const { prompt, label } = props;
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(() => prompt.length > 180 || prompt.split("\n").length > 2);
  const text = useRef<HTMLParagraphElement>(null);
  const textId = useId();
  // Whether two lines hold it, measured where the window lays it out.
  useLayoutEffect(() => {
    const element = text.current;
    if (element === null || open || element.clientHeight === 0) return;
    setLong(element.scrollHeight > element.clientHeight + 1);
  }, [open]);
  return (
    <div className={styles.prompt}>
      {label !== undefined && <span className="vh">{`${label}: `}</span>}
      <p
        id={textId}
        ref={text}
        className={styles.promptText}
        data-open={open ? "true" : undefined}
        data-code={props.code === true ? "true" : undefined}
      >
        {prompt}
      </p>
      {(long || open) && (
        <button
          type="button"
          className={styles.more}
          aria-expanded={open}
          aria-controls={textId}
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron-right" size={12} className={styles.chevron ?? ""} />
          {open ? JOB_WORDS.showLess : props.more}
        </button>
      )}
    </div>
  );
}

/** Changes when a job runs: a day and a time, or its five fields. Never what it does. */
function ScheduleEditor(props: { dawg: Dawg; job: DawgJob; onDone(): void }) {
  const { dawg, job, onDone } = props;
  const actions = useActions();
  const [parsed] = useState<DayAndTime | null>(() => dayAndTime(job.cron));
  const [day, setDay] = useState<JobDay>(parsed?.day ?? "day");
  const [time, setTime] = useState(parsed === null ? "" : clockText(parsed.hour, parsed.minute));
  const [cron, setCron] = useState(job.cron);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const problemId = useId();
  const hintId = useId();
  const fieldId = useId();
  useEffect(() => {
    field.current?.focus();
  }, []);

  const save = async () => {
    if (saving) return;
    let next: string;
    if (parsed !== null) {
      const at = parseTime(time);
      if (at === null) {
        setProblem(JOB_WORDS.badTime);
        field.current?.focus();
        return;
      }
      next = cronOf({ day, ...at });
    } else {
      const five = fiveFields(cron);
      if (five === null) {
        setProblem(JOB_WORDS.noCron);
        field.current?.focus();
        return;
      }
      next = five;
    }
    if (next === job.cron) {
      onDone();
      return;
    }
    setSaving(true);
    const refused = await actions.setJobSchedule(dawg.id, job.id, next);
    setSaving(false);
    if (refused === null) onDone();
    else {
      setProblem(refused);
      field.current?.focus();
    }
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      runTask(save());
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onDone();
    }
  };
  const described = [problem === null ? null : problemId, hintId].filter((one) => one !== null);
  const fieldProps = {
    ref: field,
    id: fieldId,
    type: "text",
    autoComplete: "off",
    spellCheck: false,
    "aria-invalid": problem === null ? undefined : true,
    "aria-describedby": described.join(" "),
    onKeyDown: onKey,
  } as const;

  return (
    <fieldset className={styles.editor}>
      <legend className="vh">{JOB_WORDS.changeSchedule}</legend>
      {parsed !== null ? (
        <>
          <span>{JOB_WORDS.every}</span>
          {/* biome-ignore lint/a11y/useSemanticElements: a row of pressed buttons, as the design draws it */}
          <span className={styles.days} role="group" aria-label={JOB_WORDS.day}>
            {EDITOR_DAYS.map((one) => (
              <button
                key={String(one.day)}
                type="button"
                className={styles.dayButton}
                aria-pressed={one.day === day}
                aria-label={one.long}
                onClick={() => setDay(one.day)}
              >
                {one.short}
              </button>
            ))}
          </span>
          <span>{JOB_WORDS.at}</span>
          <input
            {...fieldProps}
            aria-label={JOB_WORDS.time}
            className={styles.time}
            value={time}
            onChange={(event) => {
              setTime(event.target.value);
              setProblem(null);
            }}
          />
        </>
      ) : (
        <>
          <label htmlFor={fieldId}>{JOB_WORDS.cron}</label>
          <input
            {...fieldProps}
            className={styles.cronField}
            value={cron}
            onChange={(event) => {
              setCron(event.target.value);
              setProblem(null);
            }}
          />
        </>
      )}
      <span className={styles.grow} />
      <Button size="sm" variant="primary" disabled={saving} onClick={() => runTask(save())}>
        {JOB_WORDS.saveSchedule}
      </Button>
      <Button size="sm" variant="ghost" onClick={onDone}>
        {JOB_WORDS.cancel}
      </Button>
      {problem !== null && (
        <p id={problemId} className={styles.refused} role="alert">
          {problem}
        </p>
      )}
      <p id={hintId} className={styles.hint}>
        {parsed === null && <span className={styles.hintLine}>{JOB_WORDS.cronHint}</span>}
        {JOB_WORDS.onlyTime(dawg.name)}
      </p>
    </fieldset>
  );
}
