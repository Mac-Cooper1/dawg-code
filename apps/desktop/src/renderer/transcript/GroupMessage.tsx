/**
 * Phase 6, milestone 8: a group chat's own lines in its transcript (mockup .gm, .gmt, .gl, .ps).
 *
 * - A member's message stands under its picture and name, the lead marked, with "Show work" where
 *   its turn made calls: its member session opens in place of the group chat, read-only, as a
 *   subagent's transcript does. Its words are a model's: what hides or reorders text is written
 *   out, and Markdown shows no markup of its own (no HTML, no images fetched, links ask).
 * - A member's turn is one line while it works, and a small line when it passed, was passed over,
 *   was stopped or could not answer. One that spoke shows its message instead.
 * - Where the rounds paused at a limit, a line with Continue, which only the person presses, and
 *   only while that pause is the one the group chat waits at.
 * - In a member session, its turn's prompt is what was said in the group chat, never typed.
 */
import { visibleDawgText, visibleLine, visibleText } from "@dawg/protocol";
import { memo, useMemo, useRef, useState } from "react";
import { run } from "../app/run.ts";
import { DawgPicture } from "../dawgs/DawgPicture.tsx";
import { GROUP_WORDS } from "../dawgs/group-words.ts";
import { useRosterDawg } from "../dawgs/roster-dawg.ts";
import { Markdown } from "../markdown/index.ts";
import { groupOfSession } from "../state/dawg-groups.ts";
import { useActions, useAppStore } from "../state/store.ts";
import type {
  AssistantTextItem,
  MemberTurnItem,
  RoundsEndItem,
  UserMessageItem,
} from "../state/types.ts";
import { Button, Icon, Spinner } from "../ui/index.ts";
import type { TranscriptEnv } from "./env.ts";
import styles from "./GroupMessage.module.css";
import origin from "./OriginMessage.module.css";

/** A model's words as a member's message shows them. */
export function memberText(text: string): string {
  return visibleDawgText(text.replace(/\r\n?/g, "\n"));
}

/** Whether a member leads the group chat this session is. */
function useIsLead(sessionId: string, dawgId: string): boolean {
  return useAppStore((state) => groupOfSession(state.dawgs.groups, sessionId)?.lead === dawgId);
}

export const GroupMessage = memo(function GroupMessage({
  item,
  member,
  env,
}: {
  item: AssistantTextItem;
  member: NonNullable<AssistantTextItem["member"]>;
  env: TranscriptEnv;
}) {
  const dawg = useRosterDawg(member.id, member.name);
  const lead = useIsLead(env.sessionId, member.id);
  const name = dawg?.name ?? member.name;
  const text = useMemo(() => memberText(item.text), [item.text]);
  const openWork = env.openSubagent;
  return (
    <article className={styles.message} aria-label={GROUP_WORDS.messageFrom(name)}>
      {dawg !== null && <DawgPicture picture={dawg.picture} size={36} dawgId={dawg.id} />}
      <div className={styles.body}>
        <p className={styles.head}>
          <b className={styles.name}>{name}</b>
          {lead ? (
            <span className={styles.tag}>{GROUP_WORDS.lead}</span>
          ) : (
            dawg?.role != null && <span className={styles.role}>{dawg.role}</span>
          )}
          {member.toolUses > 0 && openWork !== null && (
            <button
              type="button"
              className={styles.work}
              data-agent-id={member.agentId}
              aria-label={GROUP_WORDS.showWorkOf(name)}
              onClick={() => openWork(member.agentId)}
            >
              <Icon name="chevron-right" size={12} />
              {GROUP_WORDS.showWork}
            </button>
          )}
        </p>
        {text.trim() !== "" && (
          <div className={styles.text} data-streaming={item.streaming ? "true" : undefined}>
            <Markdown text={text} streaming={item.streaming} onOpenLink={env.openLink} />
          </div>
        )}
      </div>
    </article>
  );
});

/** A member's turn: what it is doing, or why it said nothing. Nothing once it spoke. */
export const MemberLine = memo(function MemberLine({ item }: { item: MemberTurnItem }) {
  const { agent } = item;
  const { member } = agent;
  const dawg = useRosterDawg(member.id, member.name);
  const name = dawg?.name ?? member.name;
  let text: string;
  let live = false;
  let tone: "error" | undefined;
  if (member.passed === "pass") text = GROUP_WORDS.passed(name);
  else if (member.passed === "paused") text = GROUP_WORDS.pausedOver(name);
  else if (member.passed === "unavailable") text = GROUP_WORDS.unavailableOver(name);
  else if (agent.status === "running") {
    live = true;
    // The engine's words for the call, never its command or path; written out all the same.
    text =
      agent.activity === null
        ? GROUP_WORDS.speaking(name)
        : GROUP_WORDS.speakingAt(name, visibleLine(agent.activity, 120));
  } else if (agent.status === "queued") {
    live = true;
    text = GROUP_WORDS.gettingReady(name);
  } else if (agent.status === "failed") {
    tone = "error";
    text = visibleText(agent.error?.message ?? GROUP_WORDS.stopped(name));
  } else if (agent.status === "stopped") text = GROUP_WORDS.stopped(name);
  // It spoke: its message follows, under its name.
  else return null;
  return (
    <p className={styles.line} data-live={live ? "true" : undefined} data-tone={tone}>
      {dawg !== null && <DawgPicture picture={dawg.picture} size={16} dawgId={dawg.id} />}
      <span className={styles.lineText}>{text}</span>
      {live && <Spinner size={12} />}
    </p>
  );
});

/** How the rounds ended where the person has something to do: a pause, or the decision. */
export function RoundsEnd({ item, env }: { item: RoundsEndItem; env: TranscriptEnv }) {
  const { end } = item;
  const actions = useActions();
  const group = useAppStore((state) => groupOfSession(state.dawgs.groups, env.sessionId));
  // Continue only at the pause the group chat waits at now: the last turn, with none running.
  const current = useAppStore((state) => {
    const session = state.sessions[env.sessionId];
    return (
      session !== undefined &&
      session.activeTurnId === null &&
      session.lastTurn?.turnId === item.turnId
    );
  });
  // Review: one Continue at a time; a second press while the first is on its way is refused.
  const [continuing, setContinuing] = useState(false);
  const sent = useRef(false);
  if (end.ended === "you") {
    return (
      <p className={styles.line} data-tone="need">
        <Icon name="person" size={14} />
        <span className={styles.lineText}>{GROUP_WORDS.handedToYou(item.by)}</span>
      </p>
    );
  }
  const { pause } = end;
  if (pause === null) return null;
  const waiting = current && group !== null && group.pause !== null && !group.readOnly;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a line across the transcript, not a form's fields
    <div className={styles.pause} role="group" aria-label={GROUP_WORDS.pause(pause)}>
      <span className={styles.pauseText}>
        <Icon name="pause" size={14} />
        {GROUP_WORDS.pause(pause)}
      </span>
      {waiting && (
        <Button
          size="sm"
          title={GROUP_WORDS.continueHint}
          disabled={continuing}
          onClick={() => {
            if (sent.current) return;
            sent.current = true;
            setContinuing(true);
            run(
              actions.continueGroup(group.id).finally(() => {
                sent.current = false;
                setContinuing(false);
              }),
            );
          }}
        >
          {GROUP_WORDS.continue}
        </Button>
      )}
    </div>
  );
}

/** In a member session: its turn's prompt, the lines said in the group chat, as dawg-code gave them. */
export const GroupLines = memo(function GroupLines({
  item,
  group,
}: {
  item: UserMessageItem;
  group: NonNullable<UserMessageItem["inGroup"]>;
}) {
  const name = visibleLine(group.name, 80);
  return (
    <section className={origin.monitor} aria-label={GROUP_WORDS.linesLabel(name)}>
      <p className={origin.header}>
        <Icon name="chat" size={12} />
        <span>{GROUP_WORDS.linesFrom(name)}</span>
      </p>
      <pre
        className={origin.lines}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the lines scroll; keyboard users need to reach them
        tabIndex={0}
      >
        {visibleText(item.text)}
      </pre>
    </section>
  );
});
