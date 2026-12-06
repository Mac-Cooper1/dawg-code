/**
 * Round 6, split view: two sessions side by side in the main column, each with its own header,
 * transcript, composer and cards, and the existing resize handle between them. The side with
 * focus is the window's selected session (state/split.ts), so the side panes, the title bar's
 * pane buttons, the palette and the menus follow it.
 */
import type { SessionId } from "@dawg/protocol";
import {
  type DragEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { PullRequestStatus } from "../pull-request/PullRequestStatus.tsx";
import { selectSessionTitleBar } from "../state/selectors.ts";
import { SPLIT_RATIO, type SplitLayout, type SplitSide } from "../state/split.ts";
import { useActions, useAppStore } from "../state/store.ts";
import type { AppStore } from "../state/types.ts";
import { Chip, IconButton, Tag } from "../ui/index.ts";
import { ResizeHandle } from "./ResizeHandle.tsx";
import { SessionArea } from "./SessionArea.tsx";
import styles from "./SplitView.module.css";
import { draggedSession, endSessionDrag } from "./session-drag.ts";

const SIDE_NAME: Readonly<Record<SplitSide, string>> = { left: "Left side", right: "Right side" };

/** The width of an element, kept current as it resizes (0 until it has been laid out). */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

export function SplitView(props: { split: SplitLayout }) {
  const { split } = props;
  const actions = useActions();
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref);
  // The handle works in pixels, as it does for the sidebar and the panes; the layout keeps a
  // share of the column, so the divider stays put as the window resizes.
  const px = (share: number) => Math.round(width * share);

  return (
    <div ref={ref} className={styles.split}>
      <SplitSidePane
        side="left"
        sessionId={split.left}
        focused={split.focused === "left"}
        basis={`${split.ratio * 100}%`}
      />
      <ResizeHandle
        label="Resize the split view"
        value={px(split.ratio)}
        min={px(SPLIT_RATIO.min)}
        max={px(SPLIT_RATIO.max)}
        defaultValue={px(SPLIT_RATIO.default)}
        edge="right"
        onChange={(left) => {
          if (width <= 0) return;
          // Home, End and a double click land on the limits and the middle exactly, which pixel
          // rounding would otherwise miss by a hair.
          const exact = [SPLIT_RATIO.min, SPLIT_RATIO.max, SPLIT_RATIO.default].find(
            (share) => px(share) === left,
          );
          actions.setSplitRatio(exact ?? left / width);
        }}
      />
      <SplitSidePane side="right" sessionId={split.right} focused={split.focused === "right"} />
    </div>
  );
}

/** A prompt or question waits in the session. */
function needsYou(state: AppStore, id: SessionId): boolean {
  return (state.pending[id]?.length ?? 0) > 0 || state.sessions[id]?.status === "waiting";
}

function SplitSidePane(props: {
  side: SplitSide;
  sessionId: SessionId;
  focused: boolean;
  /** The left side's width, as a share of the column; the right side takes the rest. */
  basis?: string;
}) {
  const { side, sessionId, focused } = props;
  const actions = useActions();
  const title = useAppStore((state) => selectSessionTitleBar(state, sessionId).title);
  // Clicking or tabbing into the side without focus gives it focus, as clicking a window does.
  const take = () => {
    if (!focused) actions.focusSplitSide(side);
  };

  return (
    <section
      className={props.basis === undefined ? styles.side : `${styles.side} ${styles.sized}`}
      style={props.basis === undefined ? undefined : { flexBasis: props.basis }}
      // A part of the window for F6 (ui/regions.ts); its side and focus for ui/focus.ts.
      data-region=""
      data-split-side={side}
      data-split-focused={focused ? "true" : undefined}
      aria-label={`${SIDE_NAME[side]}: ${title}`}
      aria-current={focused ? "true" : undefined}
      onPointerDownCapture={take}
      onFocusCapture={take}
    >
      <SplitSideHeader side={side} sessionId={sessionId} focused={focused} />
      {/* Keyed by session: a side that shows another session starts afresh, as selecting does. */}
      <SessionArea key={sessionId} sessionId={sessionId} focused={focused} />
    </section>
  );
}

/**
 * A side's header: its session's title and chips (the title bar shows none in a split view), a
 * mark when the session needs the person while focus is on the other side, and swap and close.
 */
export function SplitSideHeader(props: {
  side: SplitSide;
  sessionId: SessionId;
  focused: boolean;
}) {
  const { side, sessionId, focused } = props;
  const view = useAppStore((state) => selectSessionTitleBar(state, sessionId));
  const waiting = useAppStore((state) => needsYou(state, sessionId));
  const actions = useActions();

  return (
    <div className={styles.header} data-focused={focused ? "true" : undefined}>
      <h2 className={styles.title}>{view.title}</h2>
      {waiting && !focused && <Tag tone="amber">Needs you</Tag>}
      <span className={styles.chips}>
        {view.projectName && (
          <Chip icon="folder" title="Project">
            {view.projectName}
          </Chip>
        )}
        {view.worktreeLabel && (
          <Chip icon="branch" mono title={view.worktreeTitle ?? "Runs in a worktree"}>
            {view.worktreeLabel}
          </Chip>
        )}
        {view.agentName && (
          <Chip icon="model" title={`Runs as the ${view.agentName} agent`}>
            {`agent · ${view.agentName}`}
          </Chip>
        )}
        <PullRequestStatus sessionId={sessionId} />
      </span>
      <span className={styles.grow} />
      <IconButton
        icon="swap"
        size="sm"
        label="Swap the sides"
        onClick={() => actions.swapSplitSides()}
      />
      <IconButton
        icon="close"
        size="sm"
        label={side === "left" ? "Close the left side" : "Close the right side"}
        aria-keyshortcuts={focused ? "Meta+Shift+\\" : undefined}
        onClick={() => actions.closeSplitSide(side)}
      />
    </div>
  );
}

/**
 * Dropping a session dragged from the sidebar on the main column: the half it lands on is the
 * side it opens on. Returns the handlers for the column and the zones to draw over it while a
 * drag is over it.
 */
export function useSessionDrop(onDrop: (id: SessionId, side: SplitSide) => void): {
  handlers: {
    onDragEnter(event: DragEvent<HTMLElement>): void;
    onDragOver(event: DragEvent<HTMLElement>): void;
    onDragLeave(event: DragEvent<HTMLElement>): void;
    onDrop(event: DragEvent<HTMLElement>): void;
  };
  zones: ReactNode;
} {
  const [over, setOver] = useState<SplitSide | null>(null);

  // A drag cancelled with esc, or dropped somewhere else, takes the zones away.
  useEffect(() => {
    if (over === null) return;
    const clear = () => setOver(null);
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, [over]);

  const track = useCallback((event: DragEvent<HTMLElement>) => {
    if (draggedSession() === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const box = event.currentTarget.getBoundingClientRect();
    setOver(event.clientX < box.left + box.width / 2 ? "left" : "right");
  }, []);

  const handlers = {
    onDragEnter: track,
    onDragOver: track,
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      const next = event.relatedTarget;
      if (!(next instanceof Node) || !event.currentTarget.contains(next)) setOver(null);
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      const id = draggedSession();
      if (id === null) return;
      event.preventDefault();
      const box = event.currentTarget.getBoundingClientRect();
      const side = event.clientX < box.left + box.width / 2 ? "left" : "right";
      setOver(null);
      endSessionDrag();
      onDrop(id, side);
    },
  };

  const zones =
    over === null ? null : (
      <div className={styles.zones} aria-hidden="true">
        {(["left", "right"] as const).map((side) => (
          <div key={side} className={styles.zone} data-over={over === side ? "true" : undefined}>
            <span className={styles.zoneLabel}>
              {side === "left" ? "Open on the left" : "Open on the right"}
            </span>
          </div>
        ))}
      </div>
    );

  return { handlers, zones };
}
