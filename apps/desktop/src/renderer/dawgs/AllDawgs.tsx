import type { Dawg, UnreadableDawg } from "@dawg/protocol";
import { type ReactNode, useId, useState } from "react";
import { run } from "../app/run.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, Icon, IconButton } from "../ui/index.ts";
import styles from "./AllDawgs.module.css";
import { DawgPicture } from "./DawgPicture.tsx";
import { DeleteDawg } from "./DeleteDawg.tsx";
import { FirstVisit } from "./FirstVisit.tsx";
import { type HeadlinePart, headline, subline } from "./headline.ts";
import { nextPhrase } from "./job-schedule.ts";
import { JOB_WORDS } from "./job-words.ts";
import { REPORT_WORDS } from "./report-words.ts";
import { nextJobAt, type RosterEntry, readOut, selectRoster, stateLine, toneOf } from "./select.ts";
import { listed, STATE_NAMES, WORDS } from "./words.ts";

/** With more than this many, the cards are smaller. */
const LARGE_CARDS = 11;

/** The tab's front page: who needs the person, then everybody, in the roster's order. */
export function AllDawgs() {
  const entries = useAppStore(selectRoster);
  const phase = useAppStore((state) => state.dawgs.phase);
  const problem = useAppStore((state) => state.dawgs.problem);
  const actions = useActions();
  if (entries.length === 0) {
    if (phase === "ready") return <FirstVisit />;
    return (
      <div className={styles.waiting}>
        {phase === "loading" ? (
          <p role="status">{WORDS.loading}</p>
        ) : (
          <>
            <h2 className={styles.waitingTitle}>{WORDS.notLoaded}</h2>
            <p>{problem}</p>
            <Button onClick={() => run(actions.readDawgs())}>{WORDS.again}</Button>
          </>
        )}
      </div>
    );
  }
  const many = entries.length > LARGE_CARDS;
  return (
    <div className={styles.page}>
      <div className={styles.all}>
        <div className={styles.top}>
          <Headline entries={entries} />
          <TopButtons />
        </div>
        <ul className={many ? styles.many : styles.grid}>
          {entries.map((entry) => (
            <li key={entry.id}>
              {entry.kind === "dawg" ? (
                <Card dawg={entry.dawg} small={many} />
              ) : (
                <BrokenCard dawg={entry.dawg} />
              )}
            </li>
          ))}
          <li>
            <button type="button" className={styles.add} onClick={() => run(actions.newDawg())}>
              <span className={styles.plus}>
                <Icon name="plus" />
              </span>
              <span>
                <span className={styles.addTitle}>{WORDS.newDawg}</span>
                {WORDS.newCard}
              </span>
            </button>
          </li>
        </ul>
      </div>
    </div>
  );
}

function Headline(props: { entries: readonly RosterEntry[] }) {
  const pausedAll = useAppStore((state) => state.dawgs.activity.pauseAll === true);
  const settingsProblem = useAppStore((state) => state.dawgs.activity.settingsProblem);
  const team = props.entries.flatMap((entry) => (entry.kind === "dawg" ? [entry.dawg] : []));
  // Review: settings the engine cannot read hold every run back, as "Pause all" would.
  if (settingsProblem !== null) {
    return (
      <div className={styles.say}>
        <h2 className={styles.headline}>{REPORT_WORDS.settingsProblem}</h2>
        <p className={styles.sub}>{settingsProblem}</p>
      </div>
    );
  }
  // Milestone 13: under "Pause all", that first, and whose question stays open.
  if (pausedAll) {
    const asking = team.filter(({ state }) => state === "needs-you").map(({ name }) => name);
    const open =
      asking.length === 0
        ? ""
        : asking.length === 1
          ? REPORT_WORDS.questionStays(listed(asking))
          : REPORT_WORDS.questionsStay(listed(asking));
    return (
      <div className={styles.say}>
        <h2 className={styles.headline}>{REPORT_WORDS.allPaused}</h2>
        <p className={styles.sub}>{`${REPORT_WORDS.allPausedText} ${open}`.trim()}</p>
      </div>
    );
  }
  const parts = headline(team);
  const under = subline(team);
  return (
    <div className={styles.say}>
      <h2 className={styles.headline}>
        {parts.length === 0 ? WORDS.all : <Parts parts={parts} />}
      </h2>
      {under.length > 0 && (
        <p className={styles.sub}>
          <Parts parts={under} />
        </p>
      )}
    </div>
  );
}

/** A sentence's pieces: each name opens its dawg. */
function Parts(props: { parts: readonly HeadlinePart[] }) {
  const actions = useActions();
  return (
    <>
      {props.parts.map(({ text, dawgId, tone }, index) =>
        dawgId === undefined ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in order.
          <span key={index}>{text}</span>
        ) : (
          <button
            key={dawgId}
            type="button"
            className={styles.who}
            data-tone={tone}
            onClick={() => actions.openDawg(dawgId)}
          >
            {text}
          </button>
        ),
      )}
    </>
  );
}

/** Milestone 13: "Pause all" or "Resume all", and the way to the Dawgs settings. */
function TopButtons() {
  const actions = useActions();
  const pausedAll = useAppStore((state) => state.dawgs.activity.pauseAll === true);
  return (
    <div className={styles.topButtons}>
      <Button
        size="sm"
        variant={pausedAll ? "primary" : "default"}
        icon={pausedAll ? "play" : "pause"}
        onClick={() => run(actions.setPauseAll(!pausedAll))}
      >
        {pausedAll ? REPORT_WORDS.resumeAll : REPORT_WORDS.pauseAll}
      </Button>
      <IconButton
        icon="settings"
        size="sm"
        label={REPORT_WORDS.dawgsSettings}
        onClick={() => {
          actions.setSettingsPage("dawgs");
          actions.setView("settings");
        }}
      />
    </div>
  );
}

function Frame(props: {
  labelledBy: string;
  tone?: ReturnType<typeof toneOf>;
  picture: ReactNode;
  name: string;
  /** What it is for, under its name. */
  purpose: string | null;
  text: string;
  line: string;
  hit?: ReactNode;
  button?: ReactNode;
}) {
  return (
    <article className={styles.card} data-tone={props.tone} aria-labelledby={props.labelledBy}>
      {props.hit}
      <div className={styles.top}>
        {props.picture}
        <div className={styles.title}>
          <h3 id={props.labelledBy} className={styles.name}>
            {props.name}
          </h3>
          {props.purpose !== null && <span className={styles.role}>{props.purpose}</span>}
        </div>
      </div>
      <p className={styles.description}>
        <span>{props.text}</span>
      </p>
      <div className={styles.foot} data-tone={props.tone}>
        <span className={styles.line}>{props.line}</span>
        {props.button}
      </div>
    </article>
  );
}

/** Milestone 15: a resting dawg's card says when it runs a job next, if it has one. */
function restingLine(dawg: Dawg): string {
  const next = nextJobAt(dawg);
  return next === null ? STATE_NAMES.resting : JOB_WORDS.nextRun(nextPhrase(next, Date.now()));
}

function Card(props: { dawg: Dawg; small: boolean }) {
  const { dawg } = props;
  const { id, name, state } = dawg;
  const actions = useActions();
  const titleId = useId();
  return (
    <Frame
      labelledBy={titleId}
      tone={toneOf(state)}
      picture={
        <DawgPicture
          picture={dawg.picture}
          size={props.small ? 40 : 84}
          state={state}
          dawgId={id}
        />
      }
      name={name}
      purpose={dawg.role}
      text={dawg.description}
      line={stateLine(dawg) ?? restingLine(dawg)}
      hit={
        <button
          type="button"
          className={styles.hit}
          aria-label={`${WORDS.open(name)}. ${readOut(dawg)}`}
          onClick={() => actions.openDawg(id)}
        />
      }
      button={
        state === "needs-you" ? (
          <Button
            size="sm"
            className={styles.button ?? ""}
            aria-label={`${WORDS.answer}, ${name}`}
            onClick={() => actions.openDawg(id)}
          >
            {WORDS.answer}
          </Button>
        ) : dawg.paused ? (
          <Button
            size="sm"
            variant="ghost"
            className={styles.button ?? ""}
            aria-label={`${WORDS.resume}, ${name}`}
            onClick={() => run(actions.setDawgPaused(id, false))}
          >
            {WORDS.resume}
          </Button>
        ) : state === "finished" || state === "failed" ? (
          // Milestone 13: its report waits in Activity.
          <Button
            size="sm"
            variant="ghost"
            className={styles.button ?? ""}
            aria-label={`${REPORT_WORDS.readReport}, ${name}`}
            onClick={() => actions.openDawg(id, "activity")}
          >
            {REPORT_WORDS.readReport}
          </Button>
        ) : null
      }
    />
  );
}

/** A folder that cannot be read: what is wrong with it, and the one thing that can be done. */
function BrokenCard(props: { dawg: UnreadableDawg }) {
  const { dawg } = props;
  const name = dawg.name ?? WORDS.unnamed;
  const titleId = useId();
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <Frame
        labelledBy={titleId}
        picture={
          <span className={styles.broken} aria-hidden="true">
            <Icon name="alert" size={20} />
          </span>
        }
        name={name}
        purpose={null}
        text={dawg.message}
        line={WORDS.unreadable}
        button={
          <Button
            size="sm"
            variant="danger"
            className={styles.button ?? ""}
            aria-label={WORDS.deleteNamed(name)}
            onClick={() => setDeleting(true)}
          >
            {WORDS.delete}
          </Button>
        }
      />
      <DeleteDawg dawgId={dawg.id} name={name} open={deleting} onOpenChange={setDeleting} />
    </>
  );
}
