/**
 * The card a dawg raises in a chat when it asks to make a job (Phase 6, milestone 15; the approved
 * design's `start=jobask`): "Permission needed", what it wants to run and when, the name it
 * suggests (the person's to change), the schedule in words beside its cron, and the whole prompt
 * each run is given. "Make the job" (⏎) is the only yes; "No…" (esc) leads to a note for the dawg.
 *
 * - Only the person answers it: no rule, mode or setting does, and it is asked one at a time.
 * - The name is sent as the person left it (`DawgJobAnswer`). One the engine refuses stands under
 *   the field in its words, with what was typed kept, and the card stays open.
 * - Asked to change a job (`replaces`), it shows the job as it is now above what it would become.
 * - Every text is a dawg's: shown written out, never followed.
 * - The first job the person makes brings milestone 16's offer under its card, once: to keep dawgs
 *   working after Quit, and to open at login (./BackgroundOffer.tsx).
 * - Milestone 18: one that starts on an event has the event where the schedule is, written out in
 *   full in a block of its own: the folder, the whole command, or the repository and pull request.
 */
import {
  type DawgJobAsk,
  type DawgTrigger,
  type PermissionResponse,
  visibleDawgText,
  visibleText,
} from "@dawg/protocol";
import { memo, useEffect, useId, useRef, useState } from "react";
import card from "../cards/DecisionCard.module.css";
import { DecisionFrame, DecisionRecord, useFocusOnAppear } from "../cards/DecisionFrame.tsx";
import { CANCELLED_RECORD } from "../cards/records.ts";
import { MODE_INFO } from "../lib/modes.ts";
import { TextWithCode } from "../markdown/index.ts";
import type { Refusal } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import type { PermissionItem } from "../state/types.ts";
import type { TranscriptEnv } from "../transcript/env.ts";
import { Button, Icon } from "../ui/index.ts";
import { BackgroundOfferContainer } from "./BackgroundOffer.tsx";
import { TextField } from "./Fields.tsx";
import styles from "./JobAsk.module.css";
import { eventInFull, eventLabel, jobIcon } from "./job-event.tsx";
import { jobName } from "./job-schedule.ts";
import { JOB_WORDS } from "./job-words.ts";
import proposal from "./Proposal.module.css";
import { WORDS } from "./words.ts";

/** A name as the person types it, with whatever hides or reorders it written out at once. */
const typed = (text: string) => visibleDawgText(text, { oneLine: true });

/** The name a yes gave the job: the person's, or the one the dawg suggested. */
function answeredName(item: PermissionItem, ask: DawgJobAsk): string {
  const given = item.response?.behavior === "allow" ? item.response.updatedInput?.name : undefined;
  return jobName((typeof given === "string" ? given : ask.name).trim());
}

/** The one-line record an answered job card leaves in the chat. */
export function jobRecord(item: PermissionItem): string {
  const ask = item.request.dawgJob;
  if (item.state === "cancelled") return CANCELLED_RECORD;
  const { response } = item;
  if (response === null || ask === undefined) return "Answered";
  if (response.behavior === "deny") return JOB_WORDS.saidNo(response.message?.trim() ?? "");
  const schedule = visibleText(ask.schedule);
  const name = answeredName(item, ask);
  return ask.replaces === null ? JOB_WORDS.made(name, schedule) : JOB_WORDS.changed(name, schedule);
}

export interface JobAskCardProps {
  item: PermissionItem;
  shownAgain: boolean;
  autoFocus: boolean;
  env: TranscriptEnv;
}

/** A permission request that carries a job a dawg asks to make, in its chat. */
export const JobAskCard = memo(function JobAskCard(props: JobAskCardProps) {
  const { item, env } = props;
  const ask = item.request.dawgJob;
  if (ask === undefined) return null;
  if (item.state === "pending") return <PendingJobAsk {...props} ask={ask} />;
  const made = item.state !== "cancelled" && item.response?.behavior === "allow";
  return (
    <div className={card.answered}>
      <DecisionRecord
        icon={jobIcon(ask.trigger)}
        text={jobRecord(item)}
        shown={props.shownAgain}
        onShowAgain={(shown) => env.showCardAgain(item.requestId, shown)}
      />
      {made && <OpenJobs dawgId={ask.by.dawgId} />}
      {props.shownAgain && <JobShown item={item} ask={ask} />}
      {made && <BackgroundOfferContainer requestId={item.requestId} />}
    </div>
  );
});

/** "Open Jobs": the dawg's Jobs view, where the job now is. */
function OpenJobs({ dawgId }: { dawgId: string }) {
  const there = useAppStore((state) => dawgId in state.dawgs.dawgs);
  const actions = useActions();
  if (!there) return null;
  return (
    <button
      type="button"
      className={`${card.link} ${styles.open}`}
      onClick={() => actions.openDawg(dawgId, "jobs")}
    >
      {JOB_WORDS.openJobs}
    </button>
  );
}

/** The schedule in words beside its cron, over the whole prompt. */
function Schedule(props: {
  heading: string;
  cron: string;
  prompt: string;
  label: string;
  event?: DawgTrigger | undefined;
}) {
  const { event } = props;
  return (
    <div className={styles.schedule}>
      <div className={styles.scheduleHead}>
        <span>{props.heading}</span>
        {props.cron !== "" && <span className={styles.cron}>{visibleText(props.cron)}</span>}
      </div>
      {event !== undefined && (
        <>
          <section
            aria-label={eventLabel(event)}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a long command scrolls; keyboard users need to reach it
            tabIndex={0}
          >
            <pre className={`${styles.prompt} ${styles.event}`}>{eventInFull(event)}</pre>
          </section>
          <div className={styles.scheduleHead}>
            <span>{JOB_WORDS.prompt}</span>
          </div>
        </>
      )}
      {/* A labelled region, so a long prompt can be reached and scrolled from the keyboard. */}
      <section
        aria-label={props.label}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the prompt scrolls; keyboard users need to reach it
        tabIndex={0}
      >
        <pre className={styles.prompt}>{visibleText(props.prompt)}</pre>
      </section>
    </div>
  );
}

/** The job as it is now, when the dawg asks to change what it does. */
function Now({ replaces }: { replaces: NonNullable<DawgJobAsk["replaces"]> }) {
  return (
    <div className={styles.now}>
      <span className={styles.nowLabel}>{JOB_WORDS.now}</span>
      <Schedule
        heading={JOB_WORDS.nowJob(jobName(replaces.name), visibleText(replaces.schedule))}
        cron=""
        event={replaces.trigger}
        prompt={replaces.prompt}
        label={`${JOB_WORDS.now}: ${JOB_WORDS.prompt}`}
      />
    </div>
  );
}

function PendingJobAsk(props: JobAskCardProps & { ask: DawgJobAsk }) {
  const { item, env, autoFocus, ask } = props;
  const { request } = item;
  const actions = useActions();
  const [name, setName] = useState(ask.name);
  const [touched, setTouched] = useState(false);
  const [mode, setMode] = useState<"main" | "no">("main");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const makeRef = useRef<HTMLButtonElement>(null);
  const noRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const noteId = useId();
  useFocusOnAppear(makeRef, autoFocus);

  const answer = async (response: PermissionResponse) => {
    if (busy) return;
    setBusy(true);
    const refused = await actions.answerDawgProposal(env.sessionId, item.requestId, response);
    if (refused === null && response.behavior === "allow" && ask.replaces === null) {
      actions.offerBackgroundWork(item.requestId);
    }
    // Answered, the card leaves; refused, it stays with the refusal at its field.
    setRefusal(refused);
    setBusy(false);
  };
  const shown = name.trim();
  const make = () => {
    if (shown === "") {
      setRefusal({ field: "name", message: JOB_WORDS.needsName });
      return;
    }
    void answer({ behavior: "allow", scope: "once", updatedInput: { name } });
  };
  const sayNo = () => {
    const message = note.trim();
    void answer(message === "" ? { behavior: "deny" } : { behavior: "deny", message });
  };
  // Moving between the answers and the note keeps focus with the person.
  const switched = useRef(false);
  useEffect(() => {
    if (!switched.current) return;
    switched.current = false;
    (mode === "no" ? noteRef.current : noRef.current)?.focus();
  }, [mode]);
  const openNo = () => {
    switched.current = true;
    setMode("no");
  };
  const back = () => {
    switched.current = true;
    setMode("main");
  };
  const shortcuts =
    mode === "main"
      ? { primary: make, secondary: make, escape: openNo }
      : { primary: null, secondary: sayNo, escape: back };

  const nameProblem =
    refusal !== null && refusal.field === "name"
      ? refusal.message
      : touched
        ? null
        : (ask.problems.name ?? null);
  // Review: why no job can be made now, until an answer says otherwise. The button stays, since
  // the person may mend it and answer again.
  // Milestone 18: or why this one cannot, while there is no room for it.
  const blocked = ask.problems.jobs ?? ask.problems.trigger;
  const unread = blocked === undefined ? null : visibleText(blocked);
  const general =
    refusal === null ? unread : refusal.field === "name" ? null : visibleText(refusal.message);
  const nameNote = [
    ask.writtenOut.includes("name") ? WORDS.writtenOutHere : null,
    JOB_WORDS.nameNote,
  ]
    .filter((one) => one !== null)
    .join(" ");
  const who = visibleDawgText(ask.by.name, { oneLine: true });

  return (
    <DecisionFrame
      icon={jobIcon(ask.trigger)}
      heading={JOB_WORDS.permission}
      label={`${JOB_WORDS.permission}: ${request.title}`}
      shortcuts={busy ? null : shortcuts}
    >
      {ask.writtenOut.length > 0 && (
        <p className={proposal.written} role="note">
          <Icon name="alert" size={14} />
          {WORDS.writtenOut}
        </p>
      )}
      <p className={card.title}>
        <TextWithCode text={request.title} />
      </p>
      {ask.replaces !== null && <Now replaces={ask.replaces} />}
      <TextField
        label={JOB_WORDS.name}
        value={name}
        onChange={(text) => {
          setName(typed(text));
          setTouched(true);
          if (refusal?.field === "name") setRefusal(null);
        }}
        problem={nameProblem}
        note={nameNote}
      />
      <Schedule
        heading={
          ask.trigger === undefined
            ? JOB_WORDS.schedule(visibleText(ask.schedule))
            : JOB_WORDS.event(visibleText(ask.schedule))
        }
        cron={ask.cron}
        event={ask.trigger}
        prompt={ask.prompt}
        label={JOB_WORDS.prompt}
      />
      {ask.writtenOut.includes("prompt") && <p className={card.hint}>{WORDS.writtenOutHere}</p>}
      <p className={card.hint}>
        {ask.replaces !== null && ask.replaces.mode !== ask.mode
          ? JOB_WORDS.stricterNow(MODE_INFO[ask.mode].label, MODE_INFO[ask.replaces.mode].label)
          : JOB_WORDS.runsIn(MODE_INFO[ask.mode].label)}
      </p>
      {request.reason && (
        <p className={card.why}>
          <TextWithCode text={request.reason} />
        </p>
      )}
      {general !== null && (
        <p className={card.error} role="alert">
          {general}
        </p>
      )}
      {mode === "main" ? (
        <div className={card.stack}>
          <div className={card.actions}>
            <Button
              ref={makeRef}
              variant="primary"
              kbd="⏎"
              aria-keyshortcuts="Enter Meta+Enter"
              disabled={busy}
              onClick={make}
            >
              {ask.replaces === null ? JOB_WORDS.make : JOB_WORDS.change}
            </Button>
            <Button
              ref={noRef}
              variant="danger"
              kbd="esc"
              aria-keyshortcuts="Escape"
              disabled={busy}
              onClick={openNo}
            >
              {JOB_WORDS.no}
            </Button>
          </div>
          <p className={card.hint}>{JOB_WORDS.hint}</p>
        </div>
      ) : (
        <div className={card.stack}>
          <label className={card.fieldLabel} htmlFor={noteId}>
            {JOB_WORDS.tellWhy(who)}
          </label>
          <textarea
            ref={noteRef}
            id={noteId}
            className={card.field}
            rows={2}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className={card.actions}>
            <Button
              variant="danger"
              kbd="⌘⏎"
              aria-keyshortcuts="Meta+Enter"
              disabled={busy}
              onClick={sayNo}
            >
              {JOB_WORDS.sayNo}
            </Button>
            <Button variant="ghost" kbd="esc" aria-keyshortcuts="Escape" onClick={back}>
              {JOB_WORDS.back}
            </Button>
          </div>
        </div>
      )}
    </DecisionFrame>
  );
}

/** The card shown again once answered: read-only, with the name it was given. */
function JobShown({ item, ask }: { item: PermissionItem; ask: DawgJobAsk }) {
  const { request, response } = item;
  return (
    <DecisionFrame
      icon={jobIcon(ask.trigger)}
      heading="Permission"
      label={`Permission, answered: ${request.title}`}
      shortcuts={null}
      readOnly
    >
      <p className={card.title}>
        <TextWithCode text={request.title} />
      </p>
      {ask.replaces !== null && <Now replaces={ask.replaces} />}
      <dl className={styles.named}>
        <dt>{JOB_WORDS.name}</dt>
        <dd>{answeredName(item, ask)}</dd>
      </dl>
      <Schedule
        heading={
          ask.trigger === undefined
            ? JOB_WORDS.schedule(visibleText(ask.schedule))
            : JOB_WORDS.event(visibleText(ask.schedule))
        }
        cron={ask.cron}
        event={ask.trigger}
        prompt={ask.prompt}
        label={JOB_WORDS.prompt}
      />
      {request.reason && (
        <p className={card.why}>
          <TextWithCode text={request.reason} />
        </p>
      )}
      {response?.behavior === "deny" && response.message && (
        <p className={card.quote}>{response.message}</p>
      )}
    </DecisionFrame>
  );
}
