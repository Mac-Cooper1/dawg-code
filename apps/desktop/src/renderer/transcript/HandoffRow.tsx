/**
 * Phase 6, milestone 6: a handoff in a chat's transcript, as the approved mockup draws it (".ho"):
 * the dawg that handed work over on top ("Rex handed work to Scout and Biscuit"), and a line from
 * its picture down to each teammate's row. A row says what was asked, what the teammate is doing
 * now, and then its answer. "Show work" opens the teammate's run, live while it works, in place of
 * the chat, as a subagent's transcript opens.
 *
 * Each row is one `DawgSend` call (./handoffInfo.ts says which calls make one block). The line
 * runs on from one row to the next across the transcript's gap; while a teammate works its elbow
 * is dashed and moves, and stands still when motion is reduced.
 */
import type { DawgState } from "@dawg/protocol";
import { type CSSProperties, memo, useId } from "react";
import { useSpeaker } from "../app/speaker.tsx";
import { DawgPicture } from "../dawgs/DawgPicture.tsx";
import { HANDOFF_WORDS, NO_WAIT_WORDS } from "../dawgs/handoff-words.ts";
import { useRosterDawg } from "../dawgs/roster-dawg.ts";
import { listed } from "../dawgs/words.ts";
import { agentColorValue } from "../lib/agents.ts";
import { formatDuration } from "../lib/format.ts";
import { Markdown } from "../markdown/index.ts";
import type { ToolCallItem } from "../state/types.ts";
import { Icon, Spinner } from "../ui/index.ts";
import type { TranscriptEnv } from "./env.ts";
import styles from "./HandoffRow.module.css";
import {
  askedOf,
  type HandoffPhase,
  type HandoffPlace,
  handedWithoutWaiting,
  handoffPhase,
  inInbox,
  isLongAnswer,
  teammateName,
} from "./handoffInfo.ts";
import { useNow } from "./hooks.ts";

/** The teammate's mark while its row shows it: working, waiting, or how it ended. */
const MARKS: Readonly<Record<HandoffPhase, DawgState>> = {
  starting: "working",
  waiting: "waiting-for-model",
  working: "working",
  done: "resting",
  failed: "failed",
  stopped: "resting",
};

export interface HandoffRowProps {
  item: ToolCallItem;
  place: HandoffPlace;
  /** The whole answer shows, past its first lines. */
  open: boolean;
  env: TranscriptEnv;
}

/** What the teammate is doing, or did: the steps while it works, its answer when it is done. */
function Body({
  item,
  phase,
  open,
  name,
  env,
}: {
  item: ToolCallItem;
  phase: HandoffPhase;
  open: boolean;
  name: string;
  env: TranscriptEnv;
}) {
  const answerId = useId();
  const agent = item.agent;
  const steps = item.steps ?? [];
  // Milestone 14: one that did not wait and is still in the teammate's inbox has no run to show.
  if (inInbox(item)) {
    return (
      <div className={styles.body}>
        <ul className={styles.steps} aria-label={HANDOFF_WORDS.stepsOf(name)}>
          <li className={`${styles.step} ${styles.now}`}>
            <span className={styles.stepMark}>
              <Icon name="inbox" size={12} />
            </span>
            {NO_WAIT_WORDS.inboxLine(name, agent?.dawg?.ahead ?? 0)}
          </li>
        </ul>
      </div>
    );
  }
  const showWork = agent !== undefined && env.openSubagent !== null && (
    <button
      type="button"
      className={styles.link}
      data-agent-id={agent.agentId}
      aria-label={HANDOFF_WORDS.showWorkOf(name)}
      onClick={() => env.openSubagent?.(agent.agentId)}
    >
      <Icon name="chevron-right" size={12} />
      {HANDOFF_WORDS.showWork}
    </button>
  );
  if (phase === "starting" || phase === "waiting" || phase === "working") {
    const now =
      phase === "starting"
        ? HANDOFF_WORDS.starting
        : phase === "waiting"
          ? (agent?.activity ??
            (agent?.queuePosition != null ? HANDOFF_WORDS.waitingForModel : HANDOFF_WORDS.inLine))
          : null;
    return (
      <div className={styles.body}>
        <ul className={styles.steps} aria-label={HANDOFF_WORDS.stepsOf(name)}>
          {now !== null && (
            <li className={`${styles.step} ${styles.now}`}>
              <span className={styles.stepMark}>
                {phase === "waiting" ? <Icon name="clock" size={12} /> : <Spinner size={12} />}
              </span>
              {now}
            </li>
          )}
          {now === null &&
            steps.map((step, index) => {
              const latest = index === steps.length - 1;
              return (
                <li
                  // biome-ignore lint/suspicious/noArrayIndexKey: steps only ever grow at the end
                  key={index}
                  className={latest ? `${styles.step} ${styles.now}` : styles.step}
                >
                  <span className={styles.stepMark}>
                    {latest ? <Spinner size={12} /> : <Icon name="check" size={12} />}
                  </span>
                  {step}
                </li>
              );
            })}
          {now === null && steps.length === 0 && (
            <li className={`${styles.step} ${styles.now}`}>
              <span className={styles.stepMark}>
                <Spinner size={12} />
              </span>
              {HANDOFF_WORDS.workingOn}
            </li>
          )}
        </ul>
        {showWork && <div className={styles.links}>{showWork}</div>}
      </div>
    );
  }
  if (phase === "failed" || phase === "stopped") {
    const why =
      phase === "failed"
        ? HANDOFF_WORDS.failed(agent?.error?.message ?? "")
        : HANDOFF_WORDS.stopped;
    return (
      <div className={styles.body}>
        <p className={phase === "failed" ? `${styles.ended} ${styles.bad}` : styles.ended}>{why}</p>
        {showWork && <div className={styles.links}>{showWork}</div>}
      </div>
    );
  }
  const answer = agent?.result?.trim() || HANDOFF_WORDS.noAnswer;
  const long = isLongAnswer(answer);
  return (
    <div className={styles.body}>
      <div
        id={answerId}
        className={long && !open ? `${styles.answer} ${styles.clamped}` : styles.answer}
      >
        <Markdown text={answer} streaming={false} onOpenLink={env.openLink} />
      </div>
      <div className={styles.links}>
        {long && (
          <button
            type="button"
            className={styles.link}
            aria-expanded={open}
            aria-controls={answerId}
            onClick={() => env.setItemOpen(item.id, !open)}
          >
            <Icon
              name="chevron-right"
              size={12}
              className={open ? styles.chevronOpen : undefined}
            />
            {open ? HANDOFF_WORDS.showLess : HANDOFF_WORDS.showAll}
          </button>
        )}
        {showWork}
      </div>
    </div>
  );
}

export const HandoffRow = memo(function HandoffRow({ item, place, open, env }: HandoffRowProps) {
  // Before the engine has said who handed the work over: the dawg whose chat this is.
  const speaker = useSpeaker().name;
  const agent = item.agent;
  const label = agent?.dawg;
  const phase = handoffPhase(agent);
  // Milestone 14: handed over without waiting; still in the teammate's inbox.
  const noWait = handedWithoutWaiting(item);
  const inbox = inInbox(item);
  const working = (phase === "starting" || phase === "waiting" || phase === "working") && !inbox;
  const now = useNow(working);
  const teammate = useRosterDawg(label?.id ?? null, teammateName(item));
  const from = useRosterDawg(place.from?.id ?? null, place.from?.name ?? speaker);
  const name = teammate?.name ?? teammateName(item);
  const fromName = from?.name ?? speaker;
  const color = from?.picture.kind === "drawing" ? from.picture.color : "blue";
  const time =
    agent === undefined
      ? null
      : inbox
        ? NO_WAIT_WORDS.sentAt(agent.startedAt)
        : phase === "done"
          ? noWait
            ? NO_WAIT_WORDS.reportAt(agent.endedAt ?? now)
            : HANDOFF_WORDS.doneIn(formatDuration((agent.endedAt ?? now) - agent.startedAt))
          : working
            ? formatDuration(Math.max(0, now - agent.startedAt))
            : null;
  const state = inbox
    ? NO_WAIT_WORDS.inInbox
    : phase === "done"
      ? (time ?? HANDOFF_WORDS.done)
      : phase === "failed"
        ? HANDOFF_WORDS.failed(agent?.error?.message ?? "")
        : phase === "stopped"
          ? HANDOFF_WORDS.stopped
          : phase === "waiting"
            ? HANDOFF_WORDS.inLine
            : HANDOFF_WORDS.workingNow;
  return (
    <div
      className={styles.block}
      data-handoff={label?.id ?? "starting"}
      data-phase={inbox ? "inbox" : phase}
      data-no-wait={noWait ? "true" : undefined}
      style={{ "--c": agentColorValue(color) } as CSSProperties}
    >
      {place.first && (
        <p className={styles.head}>
          {from !== null && <DawgPicture picture={from.picture} size={24} dawgId={from.id} />}
          <span>
            <b>{fromName}</b> {HANDOFF_WORDS.handedWorkTo} <b>{listed(place.names)}</b>
            {place.noWait === true && NO_WAIT_WORDS.withoutWaiting}
          </span>
        </p>
      )}
      <div className={styles.row} data-last={place.last ? "true" : undefined}>
        {!place.last && <span className={styles.line} aria-hidden="true" />}
        <svg
          className={
            working
              ? `${styles.elbow} ${styles.moving}`
              : inbox
                ? `${styles.elbow} ${styles.dotted}`
                : styles.elbow
          }
          viewBox="0 0 24 34"
          aria-hidden="true"
          focusable="false"
        >
          <path d="M1 0v22a10 10 0 0 0 10 10h13" />
        </svg>
        {teammate !== null ? (
          <DawgPicture
            picture={teammate.picture}
            size={30}
            state={MARKS[phase]}
            dawgId={teammate.id}
            className={styles.picture}
          />
        ) : (
          <span className={styles.noPicture} aria-hidden="true" />
        )}
        <article className={styles.card} aria-label={HANDOFF_WORDS.rowLabel(name, state)}>
          <div className={styles.top}>
            <b className={styles.name}>{name}</b>
            {teammate?.role != null && <span className={styles.role}>{teammate.role}</span>}
            <span className={styles.grow} />
            {time !== null && (
              <span className={styles.meta}>
                {phase === "done" && <Icon name="check" size={12} className={styles.ok} />}
                {time}
              </span>
            )}
          </div>
          <p className={styles.asked}>
            <span className={styles.by}>{HANDOFF_WORDS.asked(fromName)}</span> {askedOf(item)}
          </p>
          <Body item={item} phase={phase} open={open} name={name} env={env} />
        </article>
      </div>
    </div>
  );
});
