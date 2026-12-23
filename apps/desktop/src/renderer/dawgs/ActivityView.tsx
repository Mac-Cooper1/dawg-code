/**
 * A dawg's Activity view (Phase 6, milestone 13), from the approved design: its runs on the left,
 * newest first by day, the unread ones marked; the one that shows on the right, with where it came
 * from, its report card on top, and its run as a live transcript under it, its asks answerable
 * there. Every text of a report is a model's: written out, shown as words, never followed.
 */
import {
  type Dawg,
  type DawgMemoryChange,
  type DawgRunBudget,
  type DawgRunInfo,
  type DawgRunOffer,
  type DawgRunReport,
  type SessionId,
  visibleText,
} from "@dawg/protocol";
import { useEffect, useMemo, useState } from "react";
import { run as runTask } from "../app/run.ts";
import { SpeakerContext } from "../app/speaker.tsx";
import { getBridge } from "../bridge/index.ts";
import { withInlineCode } from "../markdown/index.ts";
import { isUnread, runsInOrder, shownRunId } from "../state/dawg-activity.ts";
import { useActions, useAppStore } from "../state/store.ts";
import type { TranscriptView } from "../state/types.ts";
import { Transcript } from "../transcript/Transcript.tsx";
import { Button, Icon } from "../ui/index.ts";
import styles from "./Activity.module.css";
import { DawgPicture } from "./DawgPicture.tsx";
import { jobName } from "./job-schedule.ts";
import { JOB_WORDS } from "./job-words.ts";
import { withDefaults } from "./Limits.tsx";
import { OUTCOME_WORDS, REPORT_WORDS, STATUS_WORDS } from "./report-words.ts";
import { useRosterDawg } from "./roster-dawg.ts";
import { countOf, dayOf, minutesOf, timeOf, titleOf, whenOf } from "./run-format.ts";

const NO_RUNS: Readonly<Record<string, DawgRunInfo>> = Object.freeze({});
const NO_FLAGS: Readonly<Record<string, boolean>> = Object.freeze({});
const NO_TURNS: Readonly<Record<string, true>> = Object.freeze({});

/** How a run's mark is drawn: a shape of its own for each, so colour is never the only sign. */
export type Mark = "work" | "need" | "queue" | "fin" | "err" | "lim" | "stp";

export function markOf(run: DawgRunInfo): Mark {
  if (run.status === "queued") return "queue";
  if (run.status === "working") return "work";
  if (run.status === "waiting") return "need";
  switch (run.report?.outcome) {
    case "needs-you":
      return "need";
    case "failed":
      return "err";
    case "limit":
      return "lim";
    case "stopped":
      return "stp";
    default:
      return "fin";
  }
}

/** The word for where a run is, or how it ended. */
export function runWord(run: DawgRunInfo): string {
  if (run.status !== "ended") return STATUS_WORDS[run.status];
  return OUTCOME_WORDS[run.report?.outcome ?? "finished"];
}

/** How a word about a run is coloured: what waits on the person, and what could not finish. */
function toneOf(run: DawgRunInfo): "need" | "failed" | undefined {
  const mark = markOf(run);
  if (mark === "need") return "need";
  return mark === "err" ? "failed" : undefined;
}

/** Where a run came from, in a few words. */
function causeOf(run: DawgRunInfo): string {
  const { cause, from } = run.run;
  if (from !== null) return REPORT_WORDS.fromDawg(from.name);
  if (cause === "job") return REPORT_WORDS.job;
  if (cause === "trigger") return REPORT_WORDS.trigger;
  return REPORT_WORDS.sent;
}

export function ActivityView(props: { dawg: Dawg }) {
  const { dawg } = props;
  const { id, name } = dawg;
  const actions = useActions();
  const runs = useAppStore((state) => state.dawgs.runs[id]) ?? NO_RUNS;
  const listed = useAppStore((state) => state.dawgs.activity.listed[id]);
  const open = useAppStore((state) => state.dawgs.activity.open[id]);
  const ordered = useMemo(() => runsInOrder(runs), [runs]);
  const shownId = shownRunId(runs, open);
  const shown = shownId === null ? null : (runs[shownId] ?? null);
  // The day changes while the window stays open; a run's day is said as of now.
  const now = Date.now();
  const groups = useMemo(() => {
    const out: { day: string; runs: DawgRunInfo[] }[] = [];
    for (const run of ordered) {
      const day = run.status === "queued" ? REPORT_WORDS.inbox : dayOf(whenOf(run), now);
      const last = out.at(-1);
      if (last?.day === day) last.runs.push(run);
      else out.push({ day, runs: [run] });
    }
    return out;
  }, [ordered, now]);

  if (ordered.length === 0) {
    return (
      <div className={styles.empty}>
        {listed?.phase === "failed" ? (
          <>
            <p role="alert">{`${REPORT_WORDS.notListed} ${listed.problem ?? ""}`.trim()}</p>
            <Button size="sm" onClick={() => runTask(actions.readDawgRuns(id))}>
              {REPORT_WORDS.again}
            </Button>
          </>
        ) : listed?.phase === "ready" ? (
          <p>{REPORT_WORDS.none(name)}</p>
        ) : (
          <p role="status">{REPORT_WORDS.listing}</p>
        )}
      </div>
    );
  }
  return (
    <div className={styles.activity}>
      <nav className={styles.runs} aria-label={REPORT_WORDS.runsOf(name)}>
        {groups.map((group) => (
          <section key={group.day} className={styles.group}>
            <h3 className={styles.day}>{group.day}</h3>
            <ul className={styles.list}>
              {group.runs.map((run) => (
                <li key={run.runId}>
                  <RunRow
                    run={run}
                    on={run.runId === shownId}
                    onOpen={() => actions.openRun(id, run.runId)}
                  />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </nav>
      <section className={styles.shown} aria-label={shown === null ? undefined : titleOf(shown)}>
        {shown !== null && <RunPane key={shown.runId} dawg={dawg} run={shown} />}
      </section>
    </div>
  );
}

function RunRow(props: { run: DawgRunInfo; on: boolean; onOpen(): void }) {
  const { run, on } = props;
  // The one that shows is being read: no dot on it.
  const unread = isUnread(run) && !on;
  return (
    <button
      type="button"
      className={styles.row}
      data-on={on ? "true" : undefined}
      data-unread={unread ? "true" : undefined}
      aria-current={on ? "true" : undefined}
      onClick={props.onOpen}
    >
      <span className={styles.rowMark} aria-hidden="true">
        <span className={styles.mark} data-mark={markOf(run)} />
      </span>
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>{titleOf(run)}</span>
        <span className={styles.rowSub}>
          <span className={styles.word} data-tone={toneOf(run)}>
            {runWord(run)}
          </span>
          {` · ${causeOf(run)} · ${timeOf(whenOf(run))}`}
        </span>
      </span>
      {unread && (
        <span className={styles.dot}>
          <span className="vh">{REPORT_WORDS.notRead}</span>
        </span>
      )}
    </button>
  );
}

/** What the header says under the title: when, how long, how much; or where it is now. */
/** The limits a dawg's runs are measured against: its own, else the defaults, else dawg-code's. */
export function useRunLimits(dawgId: string): Record<DawgRunBudget, number> {
  const own = useAppStore((state) => state.dawgs.details[dawgId]?.budgets);
  const defaults = useAppStore((state) => state.dawgs.activity.defaults);
  return useMemo(() => withDefaults({ ...defaults, ...own }), [own, defaults]);
}

function metaOf(
  run: DawgRunInfo,
  name: string,
  now: number,
  limits: Record<DawgRunBudget, number>,
): string {
  if (run.status === "queued") return REPORT_WORDS.inLine(timeOf(run.sentAt), name);
  if (run.status === "waiting") return REPORT_WORDS.waiting;
  if (run.status === "working") {
    return `${REPORT_WORDS.workingSince(timeOf(whenOf(run)))} · ${REPORT_WORDS.limitOf(limits.minutesPerRun)}`;
  }
  const parts = [
    REPORT_WORDS.ran(
      dayOf(whenOf(run), now),
      timeOf(whenOf(run)),
      timeOf(run.endedAt ?? whenOf(run)),
    ),
  ];
  const report = run.report;
  if (report !== null) {
    // Review (the approved design): against its limits, "6 min of work, of its 30".
    parts.push(REPORT_WORDS.workOf(minutesOf(report.workMs), limits.minutesPerRun));
    if (report.tokens > 0) {
      parts.push(REPORT_WORDS.tokensOf(countOf(report.tokens), countOf(limits.tokensPerRun)));
    }
  }
  return parts.join(" · ");
}

function RunPane(props: { dawg: Dawg; run: DawgRunInfo }) {
  const { dawg, run } = props;
  const actions = useActions();
  const from = useRosterDawg(run.run.from?.id ?? "", run.run.from?.name ?? "");
  const going = run.status === "working" || run.status === "waiting";
  const limits = useRunLimits(dawg.id);
  return (
    <div className={styles.pane}>
      <div className={styles.top}>
        <div className={styles.topColumn}>
          <header className={styles.head}>
            <p className={styles.cause}>
              {run.run.from !== null ? (
                <>
                  {from !== null && (
                    <DawgPicture picture={from.picture} size={16} dawgId={from.id} />
                  )}
                  <span>{REPORT_WORDS.handedOver(run.run.from.name)}</span>
                </>
              ) : run.run.job !== undefined ? (
                // Milestone 15: a job's run says which job, and when it runs.
                <>
                  <Icon name="clock" size={14} />
                  <span>
                    {JOB_WORDS.fromJob(
                      jobName(run.run.job.name),
                      visibleText(run.run.job.schedule),
                    )}
                  </span>
                </>
              ) : (
                <>
                  <Icon name="send" size={14} />
                  <span>{REPORT_WORDS.sentLong}</span>
                </>
              )}
            </p>
            <div className={styles.titleRow}>
              <h2 className={styles.title}>{titleOf(run)}</h2>
              {going && (
                <Button
                  size="sm"
                  aria-label={REPORT_WORDS.stopRun(dawg.name)}
                  onClick={() => runTask(actions.stopRun(dawg.id, run.runId))}
                >
                  <Icon name="stop" size={14} />
                  {REPORT_WORDS.stop}
                </Button>
              )}
              {run.status === "queued" && (
                <Button
                  size="sm"
                  aria-label={REPORT_WORDS.takeOutRun}
                  onClick={() => runTask(actions.stopRun(dawg.id, run.runId))}
                >
                  {REPORT_WORDS.takeOut}
                </Button>
              )}
              {/* Review (the approved design): a chat that goes on from the report. */}
              {run.status === "ended" && (
                <Button size="sm" onClick={() => actions.continueRunInChat(dawg.id, run.runId)}>
                  {REPORT_WORDS.continueInChat}
                </Button>
              )}
            </div>
            <p className={styles.meta} data-tone={run.status === "waiting" ? "need" : undefined}>
              {run.status === "working" && <span className={styles.mark} data-mark="work" />}
              {run.status === "waiting" && <span className={styles.mark} data-mark="need" />}
              <span>{metaOf(run, dawg.name, Date.now(), limits)}</span>
            </p>
          </header>
          {run.status === "ended" && run.report !== null && (
            <ReportCard report={run.report} dawgId={dawg.id} sessionId={run.sessionId} />
          )}
        </div>
      </div>
      {run.status === "queued" ? (
        <p className={styles.note}>{REPORT_WORDS.notStarted}</p>
      ) : (
        <RunTranscript dawg={dawg} run={run} />
      )}
    </div>
  );
}

/** The card on top of a run that ended: how, its answer, and the four things it left. */
export function ReportCard(props: {
  report: DawgRunReport;
  dawgId: string;
  /** The run's session, whose changes to memory its "Remembered" lines can undo. */
  sessionId: SessionId | null;
}) {
  const { report, dawgId, sessionId } = props;
  const word = OUTCOME_WORDS[report.outcome];
  const say =
    report.outcome === "needs-you"
      ? (report.why ?? REPORT_WORDS.needsYouSay)
      : report.outcome === "finished"
        ? null
        : (report.why ?? (report.outcome === "stopped" ? REPORT_WORDS.stoppedSay : null));
  const files = report.files;
  return (
    <section className={styles.report} aria-label={REPORT_WORDS.report(word)}>
      <p className={styles.band} data-outcome={report.outcome}>
        <span className={styles.mark} data-mark={bandMark(report)} aria-hidden="true" />
        <b>{word}</b>
        {say !== null && <span>{visibleText(say)}</span>}
      </p>
      <div className={styles.answer}>
        {report.answer === null ? (
          <p className={styles.muted}>{REPORT_WORDS.noAnswer}</p>
        ) : (
          visibleText(report.answer)
            .split(/\n{2,}/)
            // biome-ignore lint/suspicious/noArrayIndexKey: the paragraphs of one answer, in order.
            .map((paragraph, index) => <p key={index}>{withInlineCode(paragraph)}</p>)
        )}
      </div>
      <dl className={styles.left}>
        <dt>{REPORT_WORDS.files}</dt>
        <dd>
          {files === null ? (
            <span className={styles.muted}>{REPORT_WORDS.notMeasured}</span>
          ) : files.changed.length === 0 && files.more === 0 ? (
            <span className={styles.muted}>{REPORT_WORDS.nothing}</span>
          ) : (
            <>
              {files.changed.map((file) => (
                <span key={file} className={styles.file}>
                  <Icon name="file" size={12} />
                  <code>{visibleText(file)}</code>
                </span>
              ))}
              {files.more > 0 && (
                <span className={styles.muted}>{REPORT_WORDS.moreFiles(files.more)}</span>
              )}
            </>
          )}
        </dd>
        <Remembered dawgId={dawgId} sessionId={sessionId} lines={report.remembered} />
        <Unanswered lines={report.unanswered} offers={report.offers ?? []} />
        <Lines label={REPORT_WORDS.notRun} lines={report.notRun} />
      </dl>
    </section>
  );
}

function bandMark(report: DawgRunReport): Mark {
  switch (report.outcome) {
    case "needs-you":
      return "need";
    case "failed":
      return "err";
    case "limit":
      return "lim";
    case "stopped":
      return "stp";
    default:
      return "fin";
  }
}

const NO_CHANGES: readonly DawgMemoryChange[] = Object.freeze([]);

/**
 * Review (the approved design): what the run remembered, each line with Undo (milestone 5's), from
 * the changes its session made to its dawg's memory, read with the Memory view's listing.
 */
function Remembered(props: {
  dawgId: string;
  sessionId: SessionId | null;
  lines: readonly string[];
}) {
  const { dawgId, sessionId, lines } = props;
  const actions = useActions();
  const listing = useAppStore((state) => state.dawgs.memory.dawgs[dawgId]?.listing);
  const changes = listing?.changes ?? NO_CHANGES;
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wanted = lines.length > 0 && sessionId !== null;
  useEffect(() => {
    if (wanted && listing === undefined) runTask(actions.readDawgMemory(dawgId));
  }, [wanted, listing, actions, dawgId]);
  const mine = changes.filter((change) => change.chat?.sessionId === sessionId);
  return (
    <>
      <dt>{REPORT_WORDS.remembered}</dt>
      <dd>
        {lines.length === 0 ? (
          <span className={styles.muted}>{REPORT_WORDS.nothing}</span>
        ) : (
          lines.map((line, index) => {
            const change = mine.find((one) => visibleText(one.line) === line);
            const shown = withInlineCode(visibleText(line));
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one report, in order.
              <span key={index} className={styles.lineRow}>
                <span className={styles.line} data-undone={change?.undone ? "true" : undefined}>
                  {shown}
                </span>
                {change !== undefined && change.cannotUndo === null && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={
                      change.undone ? REPORT_WORDS.rememberLine(line) : REPORT_WORDS.undoLine(line)
                    }
                    onClick={() => {
                      setBusy(true);
                      void actions
                        .undoDawgMemory(dawgId, change.id, change.undone)
                        .then((refused) => setRefusal(refused))
                        .finally(() => setBusy(false));
                    }}
                  >
                    {change.undone ? REPORT_WORDS.rememberAgain : REPORT_WORDS.undo}
                  </Button>
                )}
              </span>
            );
          })
        )}
        {refusal !== null && (
          <span className={styles.problem} role="alert">
            {refusal}
          </span>
        )}
      </dd>
    </>
  );
}

/**
 * Review (the approved design): what nobody answered, each with the grant that would let it
 * through from now on where the report offers one: given by the person, with `dawg.grant`.
 */
function Unanswered(props: { lines: readonly string[]; offers: readonly DawgRunOffer[] }) {
  const { lines, offers } = props;
  return (
    <>
      <dt>{REPORT_WORDS.unanswered}</dt>
      <dd>
        {lines.length === 0 ? (
          <span className={styles.muted}>{REPORT_WORDS.nothing}</span>
        ) : (
          lines.map((line, index) => {
            const offer = offers.find((one) => one.line === index);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one report, in order.
              <span key={index} className={styles.lineBlock}>
                <span className={styles.line}>{withInlineCode(visibleText(line))}</span>
                {offer !== undefined && <Offer offer={offer} />}
              </span>
            );
          })
        )}
      </dd>
    </>
  );
}

function Offer(props: { offer: DawgRunOffer }) {
  const { offer } = props;
  const actions = useActions();
  const dawg = useAppStore((state) => state.dawgs.dawgs[offer.dawgId]);
  const grants = useAppStore((state) => state.dawgs.details[offer.dawgId]?.grants ?? null);
  const teammate = useAppStore((state) =>
    offer.grant.kind === "dawg" && offer.grant.dawgId !== "all"
      ? state.dawgs.dawgs[offer.grant.dawgId]
      : undefined,
  );
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (grants === null) actions.readDawgDetails(offer.dawgId);
  }, [grants, actions, offer.dawgId]);
  const { grant } = offer;
  if (dawg === undefined) return null;
  let ask: string;
  let given: string;
  let has: boolean;
  if (grant.kind === "host") {
    const host = visibleText(grant.host);
    ask = REPORT_WORDS.offerHost(dawg.name, host);
    given = REPORT_WORDS.givenHost(dawg.name, host);
    has = grants?.hosts.includes(grant.host) === true;
  } else if (grant.kind === "dawg" && teammate !== undefined) {
    ask = REPORT_WORDS.offerDawg(dawg.name, teammate.name);
    given = REPORT_WORDS.givenDawg(dawg.name, teammate.name);
    const dawgs = grants?.dawgs;
    has = dawgs === "all" || (Array.isArray(dawgs) && dawgs.includes(teammate.id));
  } else {
    return null;
  }
  if (has) return <span className={styles.given}>{given}</span>;
  return (
    <span className={styles.offer}>
      <Button
        size="sm"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void actions
            .grantFromReport(offer.dawgId, grant)
            .then((refused) => setRefusal(refused === null ? null : REPORT_WORDS.notGiven(refused)))
            .finally(() => setBusy(false));
        }}
      >
        {ask}
      </Button>
      {refusal !== null && (
        <span className={styles.problem} role="alert">
          {refusal}
        </span>
      )}
    </span>
  );
}

function Lines(props: { label: string; lines: readonly string[] }) {
  return (
    <>
      <dt>{props.label}</dt>
      <dd>
        {props.lines.length === 0 ? (
          <span className={styles.muted}>{REPORT_WORDS.nothing}</span>
        ) : (
          props.lines.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one report, in order.
            <span key={index} className={styles.line}>
              {withInlineCode(visibleText(line))}
            </span>
          ))
        )}
      </dd>
    </>
  );
}

function openExternal(url: string): void {
  runTask(Promise.resolve().then(() => getBridge().shell.openExternal(url)));
}

const ignore = () => {};

/** The run's own session, live while it works, its asks answerable here. */
function RunTranscript(props: { dawg: Dawg; run: DawgRunInfo }) {
  const { run } = props;
  const { name } = props.dawg;
  const speaker = useMemo(() => ({ name, app: "Dawg Code" }), [name]);
  const sessionId = run.sessionId;
  const actions = useActions();
  const entry = useAppStore((state) =>
    sessionId === null ? undefined : state.dawgs.activity.transcripts[sessionId],
  );
  const homeDir = useAppStore((state) => state.homeDir);
  const toolCalls = useAppStore((state) => state.settings.toolCalls);
  const openItems = useAppStore((state) =>
    sessionId === null ? NO_FLAGS : (state.ui.openItems[sessionId] ?? NO_FLAGS),
  );
  const view = useMemo((): TranscriptView | null => {
    if (sessionId === null || entry === undefined) return null;
    const session = entry.slice.sessions[sessionId];
    if (session === undefined) return null;
    return {
      sessionId,
      items: entry.slice.transcripts[sessionId] ?? [],
      loaded: session.loaded,
      working: session.activeTurnId !== null,
      activeTurnId: session.activeTurnId,
      promptProgress: session.promptProgress,
      toolCallDisplay: toolCalls,
      openItems,
      shownAgain: NO_FLAGS,
      queuedTurnIds: NO_TURNS,
      cwd: session.summary.cwd,
    };
  }, [sessionId, entry, toolCalls, openItems]);
  if (sessionId === null) return null;
  if (view === null) {
    return entry?.error != null ? (
      <p className={styles.note} role="alert">{`${REPORT_WORDS.runNotRead} ${entry.error}`}</p>
    ) : (
      <p className={styles.note}>{REPORT_WORDS.readingRun}</p>
    );
  }
  const id: SessionId = sessionId;
  return (
    <section className={styles.transcript} aria-label={REPORT_WORDS.itsRun}>
      <SpeakerContext.Provider value={speaker}>
        <Transcript
          sessionId={id}
          view={view}
          homeDir={homeDir}
          autoFocusPendingCard={false}
          onSetItemOpen={(itemId, open) => actions.setItemOpen(id, itemId, open)}
          onShowCardAgain={ignore}
          onRespondPermission={(requestId, response) =>
            runTask(actions.answerRun(id, requestId, response))
          }
          onRespondQuestion={ignore}
          onRespondPlan={ignore}
          onRespondElicitation={(requestId, answer) =>
            runTask(actions.answerRunForm(id, requestId, answer))
          }
          onOpenLink={openExternal}
        />
      </SpeakerContext.Provider>
    </section>
  );
}
