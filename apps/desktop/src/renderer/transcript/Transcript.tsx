/**
 * The transcript of a session: every item in order, in a centred column that follows new output
 * until the person scrolls up. Renders only what it is given (`TranscriptProps`); it never reads
 * the store.
 *
 * Long sessions stay quick (README, "Performance") without windowing, so everything stays in the
 * page: selection across items, VoiceOver's reading order and the cards' shortcuts work as in a
 * short session.
 * - Items are drawn in groups of `GROUP_SIZE`. A group is memoised, so a streamed delta
 *   re-renders the transcript, one group and the item that changed, never every item; and it is
 *   one box the browser skips laying out and painting while it is off screen
 *   (`content-visibility: auto`), so the page lays out and paints about a screenful.
 * - A session that opens draws its newest items first, then the older ones in small steps while
 *   the window is idle.
 * - Round 9: a session shown again starts where it was left (scroll-memory.ts), drawn from there
 *   down at once.
 */

import {
  Fragment,
  memo,
  type ReactNode,
  startTransition,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { dawgOf, useSpeaker } from "../app/speaker.tsx";
import { ElicitationCard } from "../cards/ElicitationCard.tsx";
import { PermissionCard } from "../cards/PermissionCard.tsx";
import { PlanCard } from "../cards/PlanCard.tsx";
import { QuestionCard } from "../cards/QuestionCard.tsx";
import { GROUP_WORDS } from "../dawgs/group-words.ts";
import { RememberedLine } from "../dawgs/RememberedLine.tsx";
import { hookLine, hookTone, skippedLine } from "../lib/hooks.ts";
import { useReducedMotion } from "../markdown/index.ts";
import type {
  PermissionItem,
  ToolCallDisplay,
  ToolCallItem,
  TranscriptItem,
  TranscriptView,
} from "../state/types.ts";
import { Button, Spinner } from "../ui/index.ts";
import { AgentCard } from "./AgentCard.tsx";
import { AssistantText } from "./AssistantText.tsx";
import { isAgentCall } from "./agentInfo.ts";
import { CommandOutput } from "./CommandOutput.tsx";
import { CompactionView } from "./CompactionView.tsx";
import type { TranscriptProps } from "./contract.ts";
import { Divider } from "./Divider.tsx";
import { ErrorCard } from "./ErrorCard.tsx";
import type { TranscriptEnv } from "./env.ts";
import { ForkMarker, type ForkMarkerView, forkBoundary, turnNumber } from "./ForkMarker.tsx";
import { GroupMessage, MemberLine, RoundsEnd } from "./GroupMessage.tsx";
import { HandoffRow } from "./HandoffRow.tsx";
import { HookSkippedView, HookView } from "./HookView.tsx";
import {
  type HandoffPlace,
  type HandoffPlaces,
  handoffNeverStarted,
  handoffPlaces,
  isHandoffCall,
} from "./handoffInfo.ts";
import { NoteView } from "./NoteView.tsx";
import { PromptProgress } from "./PromptProgress.tsx";
import { Reasoning } from "./Reasoning.tsx";
import { SentLine } from "./SentLine.tsx";
import { TasksCard } from "./TasksCard.tsx";
import { ToolCard } from "./ToolCard.tsx";
import styles from "./Transcript.module.css";
import { TurnSummaryView, turnSummaryText } from "./TurnSummaryView.tsx";
import { defaultToolOpen } from "./toolInfo.ts";
import { UserMessage } from "./UserMessage.tsx";
import { useFollowOutput } from "./useFollowOutput.ts";

/**
 * Whether a tool item is drawn. While its permission card waits, and after the person denied it,
 * the card (or its one-line record) stands for the call.
 */
export function isToolHidden(
  permissionRequestId: string | null,
  permissions: ReadonlyMap<string, PermissionItem>,
): boolean {
  if (permissionRequestId === null) return false;
  const permission = permissions.get(permissionRequestId);
  if (!permission) return false;
  if (permission.state === "pending") return true;
  return permission.state === "answered" && permission.response?.behavior === "deny";
}

/** A short sentence for VoiceOver when an item appears live, or null to stay quiet. */
export function announcementFor(
  item: TranscriptItem,
  name = "dawg",
  dawg: string | null = null,
): string | null {
  switch (item.kind) {
    case "turn-summary":
      if (item.stopReason === "completed") return `${name} finished. ${turnSummaryText(item)}`;
      if (item.stopReason === "turn_limit") return `${name} stopped at the turn limit.`;
      if (item.stopReason === "interrupted") return "The turn was stopped.";
      return null;
    case "permission":
      // Phase 6: a teammate's or a group chat member's ask is theirs, by name.
      return item.state === "pending"
        ? `${item.request.askedBy?.name ?? name} needs permission: ${item.request.title}`
        : null;
    case "question":
      return item.state === "pending"
        ? `${item.askedBy?.name ?? name} is asking: ${item.questions.map((q) => q.question).join(" ")}`
        : null;
    case "plan":
      return item.state === "pending"
        ? `${item.askedBy?.name ?? name} has a plan ready for review.`
        : null;
    // Phase 6, milestone 8: a group chat's rounds paused, or a member handed it to the person.
    case "rounds":
      if (item.end.ended === "you") return GROUP_WORDS.handedToYou(item.by);
      return item.end.pause === null ? null : GROUP_WORDS.pausedSay(item.end.pause);
    case "elicitation":
      if (item.state !== "pending") return null;
      return item.mode === "url"
        ? `${item.server} asks you to open a page.`
        : `${item.server} asks for input.`;
    case "error":
      return `Error: ${item.error.message}`;
    case "hook":
      // A plain run is quiet; a block or a failure is news.
      return hookTone(item) === "quiet" ? null : hookLine(item);
    case "hook-skipped":
      return skippedLine(item.sources, dawg);
    default:
      return null;
  }
}

/** Polite announcements of finished turns, new decisions and errors; never streamed text. */
function useAnnouncements(view: TranscriptView): string {
  const [text, setText] = useState("");
  const seen = useRef<Set<string> | null>(null);
  const speaker = useSpeaker();
  const { name } = speaker;
  const dawg = dawgOf(speaker);
  // biome-ignore lint/correctness/useExhaustiveDependencies: starts over for another session
  useLayoutEffect(() => {
    seen.current = null;
    setText("");
  }, [view.sessionId]);
  useEffect(() => {
    if (!view.loaded) return;
    if (seen.current === null) {
      // What was there when the session loaded is history, not news.
      seen.current = new Set(view.items.map((item) => item.id));
      return;
    }
    const fresh: string[] = [];
    for (const item of view.items) {
      if (seen.current.has(item.id)) continue;
      seen.current.add(item.id);
      const sentence = announcementFor(item, name, dawg);
      if (sentence) fresh.push(sentence);
    }
    if (fresh.length > 0) setText(fresh.join(" "));
  }, [view.items, view.loaded, name, dawg]);
  return text;
}

/** Items drawn together: a delta re-renders the group holding its item, not every row. */
const GROUP_SIZE = 25;
/** Items drawn at once when a session opens, newest first: more than a tall window holds. */
export const FIRST_ROWS = 30;
/** Older items added per idle step until the whole session is drawn. */
export const BACKFILL_ROWS = 50;

/** What rows need besides their item; one object while none of it changes. */
interface RowContext {
  openItems: TranscriptView["openItems"];
  shownAgain: TranscriptView["shownAgain"];
  toolCallDisplay: ToolCallDisplay;
  activeTurnId: string | null;
  queuedTurnIds: TranscriptView["queuedTurnIds"];
  permissions: ReadonlyMap<string, PermissionItem>;
  autoFocusPendingCard: boolean;
  /** A forked session's marker, and the item it goes before (null: at the end). */
  fork: { view: ForkMarkerView; beforeItemId: string | null; onOpen: (() => void) | null } | null;
  /** Phase 6, milestone 6: where each handoff's row stands in its block. */
  handoffs: HandoffPlaces;
  /** Phase 6, milestone 5 (review): a dawg's own writes of a note it remembered, by call. */
  folded: ReadonlyMap<string, ToolCallItem>;
}

/** A row drawn alone, for a call the places do not hold yet. */
const ALONE: HandoffPlace = { first: true, last: true, from: null, names: [] };

function renderItem(item: TranscriptItem, context: RowContext, env: TranscriptEnv): ReactNode {
  const opened = context.openItems[item.id];
  switch (item.kind) {
    case "user":
      return <UserMessage item={item} env={env} />;
    case "assistant":
      // Phase 6, milestone 8: a member's message in a group chat, under its picture and name.
      if (item.member !== undefined) {
        return <GroupMessage item={item} member={item.member} env={env} />;
      }
      return <AssistantText item={item} env={env} />;
    case "reasoning":
      return <Reasoning item={item} open={opened ?? false} env={env} />;
    case "tool":
      // Phase 6, milestone 6: one dawg handing work to a teammate. One refused before anything was
      // handed over is the plain call it was, with its refusal.
      if (isHandoffCall(item) && !handoffNeverStarted(item)) {
        return (
          <HandoffRow
            item={item}
            place={context.handoffs.get(item.id) ?? ALONE}
            open={opened ?? false}
            env={env}
          />
        );
      }
      if (isAgentCall(item)) {
        return (
          <AgentCard
            item={item}
            open={opened ?? defaultToolOpen(item, context.toolCallDisplay)}
            env={env}
          />
        );
      }
      return (
        <ToolCard
          item={item}
          open={opened ?? defaultToolOpen(item, context.toolCallDisplay)}
          env={env}
        />
      );
    case "tasks":
      return (
        <TasksCard
          item={item}
          running={context.activeTurnId !== null && item.turnId === context.activeTurnId}
          open={opened ?? false}
          env={env}
        />
      );
    case "permission":
      return (
        <PermissionCard
          item={item}
          shownAgain={context.shownAgain[item.requestId] ?? false}
          autoFocus={context.autoFocusPendingCard}
          env={env}
        />
      );
    case "question":
      return (
        <QuestionCard
          item={item}
          shownAgain={context.shownAgain[item.requestId] ?? false}
          autoFocus={context.autoFocusPendingCard}
          env={env}
        />
      );
    case "plan":
      return (
        <PlanCard
          item={item}
          shownAgain={context.shownAgain[item.requestId] ?? false}
          autoFocus={context.autoFocusPendingCard}
          env={env}
        />
      );
    case "elicitation":
      return (
        <ElicitationCard
          item={item}
          shownAgain={context.shownAgain[item.requestId] ?? false}
          autoFocus={context.autoFocusPendingCard}
          env={env}
        />
      );
    case "note":
      return <NoteView item={item} />;
    case "compaction":
      return <CompactionView item={item} open={opened ?? false} env={env} />;
    case "turn-summary":
      return <TurnSummaryView item={item} />;
    case "error":
      return <ErrorCard item={item} open={opened ?? false} env={env} />;
    case "command-output":
      return <CommandOutput item={item} env={env} />;
    case "hook":
      return <HookView item={item} open={opened ?? false} env={env} />;
    case "hook-skipped":
      return <HookSkippedView item={item} env={env} />;
    case "remembered": {
      const call = item.toolCallId === null ? null : (context.folded.get(item.toolCallId) ?? null);
      const open = call === null ? false : (context.openItems[call.id] ?? false);
      return <RememberedLine item={item} env={env} call={call} open={open} />;
    }
    // Phase 6, milestone 14: what the person sent to a dawg from this coding session.
    case "sent":
      return <SentLine item={item} env={env} />;
    // Phase 6, milestone 8: a group chat's member at work, or passing; where its rounds paused.
    case "member":
      return <MemberLine item={item} />;
    case "rounds":
      return <RoundsEnd item={item} env={env} />;
  }
}

/**
 * Heights to assume for a group's items until it has been on screen once (then the browser
 * keeps its real size): rough sizes per kind (a closed tool call is one 38 px line, an answer
 * runs to several paragraphs). They only steer the scroll bar before everything has been seen.
 */
const ESTIMATED_HEIGHT: Partial<Record<TranscriptItem["kind"], number>> = {
  user: 48,
  assistant: 220,
  reasoning: 24,
  tool: 38,
  note: 24,
  compaction: 24,
  "turn-summary": 24,
  hook: 24,
  "hook-skipped": 28,
  remembered: 30,
  sent: 24,
  member: 24,
  rounds: 28,
};
const DEFAULT_HEIGHT = 120;
/** The column's gap between items, as in Transcript.module.css. */
const ROW_GAP = 12;

function estimatedHeight(items: readonly TranscriptItem[]): number {
  let height = 0;
  for (const item of items) height += (ESTIMATED_HEIGHT[item.kind] ?? DEFAULT_HEIGHT) + ROW_GAP;
  return Math.max(0, height - ROW_GAP);
}

function sameItems(a: readonly TranscriptItem[], b: readonly TranscriptItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}

interface RowGroupProps {
  items: readonly TranscriptItem[];
  context: RowContext;
  env: TranscriptEnv;
}

/**
 * A run of items: one memoised component, so a delta re-renders the group holding its item and
 * no other, and one box the browser skips laying out and painting while it is off screen.
 */
const RowGroup = memo(
  function RowGroup({ items, context, env }: RowGroupProps) {
    const rows: ReactNode[] = [];
    for (const item of items) {
      if (item.kind === "tool" && isToolHidden(item.permissionRequestId, context.permissions)) {
        continue;
      }
      // The "Remembered" line stands for it, and opens it.
      if (item.kind === "tool" && context.folded.has(item.toolCallId)) continue;
      if (context.fork !== null && context.fork.beforeItemId === item.id) {
        rows.push(
          <ForkMarker
            key={`${item.id}:fork`}
            view={context.fork.view}
            onOpen={context.fork.onOpen}
          />,
        );
      }
      if (item.kind === "user" && item.turnId !== null && context.queuedTurnIds[item.turnId]) {
        rows.push(<Divider key={`${item.id}:queued`} text="Queued message sent" />);
      }
      rows.push(<Fragment key={item.id}>{renderItem(item, context, env)}</Fragment>);
    }
    return (
      <div
        className={styles.group}
        style={{ containIntrinsicBlockSize: `auto ${estimatedHeight(items)}px` }}
        // Where a scrolled transcript was left is kept by its group (scroll-memory.ts).
        data-first-item={items[0]?.id}
      >
        {rows}
      </div>
    );
  },
  (a, b) => a.context === b.context && a.env === b.env && sameItems(a.items, b.items),
);

/**
 * The item a fork's marker goes before: the first message of a turn the fork made itself, or the
 * first item for a fork from no particular turn. Null: after everything (no such turn yet).
 */
function forkPlace(items: readonly TranscriptItem[], fork: ForkMarkerView | null): string | null {
  if (fork === null) return null;
  const boundary = forkBoundary(fork.point);
  if (boundary === null) return items[0]?.id ?? null;
  for (const item of items) {
    if (item.kind !== "user") continue;
    const n = turnNumber(item.turnId);
    if (n !== null && n >= boundary) return item.id;
  }
  return null;
}

/** Runs `callback` once the window has a moment, or soon anyway. Returns a cancel function. */
function whenIdle(callback: () => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(callback, { timeout: 120 });
    return () => cancelIdleCallback(handle);
  }
  const timer = setTimeout(callback, 16);
  return () => clearTimeout(timer);
}

/**
 * The index of the oldest item drawn. A session that opens starts with its newest `FIRST_ROWS`
 * items; older ones follow in steps of `BACKFILL_ROWS` while the window is idle, as transitions,
 * so typing, streaming and scrolling go first. New items are always drawn. Round 9: a session
 * going back to a kept place (`keptItemId`) draws from that item down at once, so the place is
 * there to scroll to.
 */
function useFirstRow(view: TranscriptView, keptItemId: string | null): number {
  const total = view.items.length;
  const [drawn, setDrawn] = useState<{ sessionId: string; first: number } | null>(null);
  let first = total;
  if (drawn !== null && drawn.sessionId === view.sessionId && drawn.first <= total) {
    first = drawn.first;
  } else if (view.loaded) {
    // Opened, or its transcript was replaced: the newest items now, the rest after.
    first = Math.max(0, total - FIRST_ROWS);
    setDrawn({ sessionId: view.sessionId, first });
  }
  if (keptItemId !== null && view.loaded) {
    const kept = view.items.findIndex((item) => item.id === keptItemId);
    if (kept >= 0 && kept < first) {
      first = kept;
      setDrawn({ sessionId: view.sessionId, first });
    }
  }

  useEffect(() => {
    if (drawn === null || drawn.first === 0) return;
    const { sessionId } = drawn;
    return whenIdle(() => {
      startTransition(() => {
        setDrawn((current) => {
          if (current === null || current.sessionId !== sessionId) return current;
          const next = Math.floor((current.first - BACKFILL_ROWS) / GROUP_SIZE) * GROUP_SIZE;
          return { sessionId, first: Math.max(0, next) };
        });
      });
    });
  }, [drawn]);

  return first;
}

/**
 * Phase 6, milestone 6: the handoffs' places, the same map while no row moved, joined or was
 * named anew: a delta in another item draws no row again.
 */
function useHandoffPlaces(
  items: readonly TranscriptItem[],
  permissions: ReadonlyMap<string, PermissionItem>,
): HandoffPlaces {
  const last = useRef<{ key: string; places: HandoffPlaces } | null>(null);
  return useMemo(() => {
    const places = handoffPlaces(items, permissions);
    const key = JSON.stringify([...places]);
    if (last.current?.key === key) return last.current.places;
    last.current = { key, places };
    return places;
  }, [items, permissions]);
}

/** Permission items by request id; the same map while they are the same items. */
function usePermissions(items: readonly TranscriptItem[]): ReadonlyMap<string, PermissionItem> {
  const last = useRef<{ list: PermissionItem[]; map: Map<string, PermissionItem> } | null>(null);
  return useMemo(() => {
    const list: PermissionItem[] = [];
    for (const item of items) if (item.kind === "permission") list.push(item);
    const previous = last.current;
    if (
      previous &&
      previous.list.length === list.length &&
      previous.list.every((p, i) => p === list[i])
    ) {
      return previous.map;
    }
    const map = new Map(list.map((item) => [item.requestId, item]));
    last.current = { list, map };
    return map;
  }, [items]);
}

/** Milestone 5 (review): the calls that write a note by its path. */
const NOTE_WRITERS = new Set(["Write", "Edit", "MultiEdit"]);
const NO_CALLS: ReadonlyMap<string, ToolCallItem> = new Map();

/** A path as written, against a folder, with `.` and `..` worked out. */
function absolutePath(cwd: string, file: string): string {
  const names: string[] = [];
  for (const name of `${file.startsWith("/") ? "" : `${cwd}/`}${file}`.split("/")) {
    if (name === "" || name === ".") continue;
    if (name === "..") names.pop();
    else names.push(name);
  }
  return `/${names.join("/")}`;
}

/**
 * Whether a finished call wrote this note: by its whole path (review), the memory folder beside
 * the chat's home, not by its name alone.
 */
function wroteNote(call: ToolCallItem, note: string, cwd: string): boolean {
  if (call.state === "running" || !NOTE_WRITERS.has(call.toolName)) return false;
  const file = call.input.file_path;
  if (typeof file !== "string") return false;
  return absolutePath(cwd, file) === absolutePath(cwd, `../memory/${note}`);
}

/**
 * Phase 6, milestone 5 (review): a dawg's own Write or Edit of the one note a "Remembered" line
 * is about, by call: the line stands for its card only when the line is the whole change (one line
 * of the index), so nothing the call wrote is hidden behind it. The same map while they stay the
 * same items.
 */
function useFoldedCalls(
  items: readonly TranscriptItem[],
  cwd: string,
): ReadonlyMap<string, ToolCallItem> {
  const last = useRef<{ pairs: TranscriptItem[]; map: ReadonlyMap<string, ToolCallItem> } | null>(
    null,
  );
  return useMemo(() => {
    if (!items.some((item) => item.kind === "remembered")) return NO_CALLS;
    const calls = new Map<string, ToolCallItem>();
    for (const item of items) if (item.kind === "tool") calls.set(item.toolCallId, item);
    const pairs: TranscriptItem[] = [];
    const map = new Map<string, ToolCallItem>();
    for (const item of items) {
      if (item.kind !== "remembered" || item.toolCallId === null) continue;
      // Third review: only a line added; a line forgotten or replaced keeps its card in sight.
      const { change } = item;
      if (change.notes !== undefined || change.about !== "line" || change.kind !== "added") {
        continue;
      }
      const call = calls.get(item.toolCallId);
      if (call === undefined || !wroteNote(call, item.change.note, cwd)) continue;
      map.set(call.toolCallId, call);
      pairs.push(item, call);
    }
    const previous = last.current;
    if (
      previous &&
      previous.pairs.length === pairs.length &&
      previous.pairs.every((p, i) => p === pairs[i])
    ) {
      return previous.map;
    }
    last.current = { pairs, map };
    return map;
  }, [items, cwd]);
}

export function Transcript(props: TranscriptProps) {
  const { view, sessionId, homeDir, autoFocusPendingCard } = props;

  // The app shell may pass new callback functions on every render; items are memoised, so they
  // get one stable environment whose functions call the latest props.
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const hasOpenInChanges = props.onOpenInChanges !== undefined;
  const hasReview = props.onReviewProjectCode !== undefined;
  const hasSubagents = props.onOpenSubagent !== undefined;
  const hasUndoMemory = props.onUndoMemory !== undefined;
  const hasOpenDawg = props.onOpenDawg !== undefined;
  const env = useMemo<TranscriptEnv>(
    () => ({
      sessionId,
      cwd: view.cwd,
      homeDir,
      setItemOpen: (itemId, open) => latest.current.onSetItemOpen(itemId, open),
      showCardAgain: (requestId, shown) => latest.current.onShowCardAgain(requestId, shown),
      respondPermission: (requestId, response) =>
        latest.current.onRespondPermission(requestId, response),
      respondQuestion: (requestId, response) =>
        latest.current.onRespondQuestion(requestId, response),
      respondPlan: (requestId, response) => latest.current.onRespondPlan(requestId, response),
      respondElicitation: (requestId, answer) =>
        latest.current.onRespondElicitation(requestId, answer),
      openLink: (url) => latest.current.onOpenLink(url),
      openInChanges: hasOpenInChanges
        ? (filePath) => latest.current.onOpenInChanges?.(filePath)
        : null,
      reviewProjectCode: hasReview
        ? (projectDir) => latest.current.onReviewProjectCode?.(projectDir)
        : null,
      openSubagent: hasSubagents ? (agentId) => latest.current.onOpenSubagent?.(agentId) : null,
      undoMemory: hasUndoMemory
        ? (dawgId, changeId, undone) =>
            latest.current.onUndoMemory?.(dawgId, changeId, undone) ?? Promise.resolve(null)
        : null,
      openDawg: hasOpenDawg ? (dawgId) => latest.current.onOpenDawg?.(dawgId) : null,
    }),
    [
      sessionId,
      view.cwd,
      homeDir,
      hasOpenInChanges,
      hasReview,
      hasSubagents,
      hasUndoMemory,
      hasOpenDawg,
    ],
  );

  const permissions = usePermissions(view.items);
  const handoffs = useHandoffPlaces(view.items, permissions);
  const folded = useFoldedCalls(view.items, view.cwd);
  const forkView = props.fork ?? null;
  const hasOpenOriginal = props.onOpenOriginal !== undefined;
  const beforeItemId = useMemo(() => forkPlace(view.items, forkView), [view.items, forkView]);
  const fork = useMemo<RowContext["fork"]>(
    () =>
      forkView === null
        ? null
        : {
            view: forkView,
            beforeItemId,
            onOpen: hasOpenOriginal ? () => latest.current.onOpenOriginal?.() : null,
          },
    [forkView, beforeItemId, hasOpenOriginal],
  );
  const context = useMemo<RowContext>(
    () => ({
      openItems: view.openItems,
      shownAgain: view.shownAgain,
      toolCallDisplay: view.toolCallDisplay,
      activeTurnId: view.activeTurnId,
      queuedTurnIds: view.queuedTurnIds,
      permissions,
      autoFocusPendingCard,
      fork,
      handoffs,
      folded,
    }),
    [
      view.openItems,
      view.shownAgain,
      view.toolCallDisplay,
      view.activeTurnId,
      view.queuedTurnIds,
      permissions,
      autoFocusPendingCard,
      fork,
      handoffs,
      folded,
    ],
  );
  const reducedMotion = useReducedMotion();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const follow = useFollowOutput(scrollerRef, columnRef, {
    reducedMotion,
    resetKey: sessionId,
    ready: view.loaded,
  });
  const first = useFirstRow(view, follow.keptItemId);
  const announcement = useAnnouncements(view);

  const total = view.items.length;
  const groups: ReactNode[] = [];
  for (let group = Math.floor(first / GROUP_SIZE); group * GROUP_SIZE < total; group++) {
    const from = Math.max(first, group * GROUP_SIZE);
    const to = Math.min(total, (group + 1) * GROUP_SIZE);
    groups.push(
      <RowGroup key={group} items={view.items.slice(from, to)} context={context} env={env} />,
    );
  }

  const empty = view.loaded && view.items.length === 0 && view.promptProgress === null;
  return (
    // Not a landmark of its own: the window's main area is one, and the log inside is named
    // "Transcript", so VoiceOver says the name once.
    <div className={styles.transcript} data-session={sessionId}>
      <div
        ref={scrollerRef}
        className={styles.scroller}
        role="log"
        aria-live="off"
        aria-label="Transcript"
        aria-busy={!view.loaded}
        onScroll={follow.onScroll}
        onWheel={follow.onWheel}
      >
        <div ref={columnRef} className={styles.column}>
          {!view.loaded ? (
            <p className={styles.quiet}>
              <Spinner size={12} />
              Loading the conversation…
            </p>
          ) : empty ? (
            (props.empty ?? (
              <p className={styles.quiet}>Nothing here yet. Send a message below to start.</p>
            ))
          ) : (
            groups
          )}
          {view.loaded && fork !== null && fork.beforeItemId === null && (
            <ForkMarker view={fork.view} onOpen={fork.onOpen} />
          )}
          {view.promptProgress && <PromptProgress progress={view.promptProgress} />}
        </div>
      </div>
      {follow.showJump && (
        <div className={styles.jump}>
          <Button size="sm" icon="chevron-down" onClick={follow.jumpToLatest}>
            Jump to latest
          </Button>
        </div>
      )}
      <div className="vh" role="status" aria-live="polite">
        {announcement}
      </div>
    </div>
  );
}
