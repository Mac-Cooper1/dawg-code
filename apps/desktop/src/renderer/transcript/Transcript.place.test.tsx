/**
 * Round 9, split view: a session shown again (a side reopened or swapped, another session and
 * back) starts where its transcript was left, unless that was the bottom (scroll-memory.ts).
 *
 * jsdom does no layout, so the scrolling area and the transcript's groups get one here: every
 * drawn group is 1,000 px tall, under the area's 26 px of padding, in a 500 px view. The items
 * are stand-ins (the real ones have their own tests).
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../state/types.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { forgetPlaces, recallPlace } from "./scroll-memory.ts";
import { FIRST_ROWS, Transcript } from "./Transcript.tsx";
import { assistantItem, makeProps, makeView, summaryItem, toolItem, userItem } from "./testing.ts";

vi.mock("./AssistantText.tsx", async () => {
  const { createElement } = await import("react");
  return {
    AssistantText: ({ item }: { item: TranscriptItem }) =>
      createElement("p", { "data-item": item.id }),
  };
});
vi.mock("./UserMessage.tsx", async () => {
  const { createElement } = await import("react");
  return {
    UserMessage: ({ item }: { item: TranscriptItem }) =>
      createElement("p", { "data-item": item.id }),
  };
});
vi.mock("./ToolCard.tsx", async () => {
  const { createElement } = await import("react");
  return {
    ToolCard: ({ item }: { item: TranscriptItem }) => createElement("p", { "data-item": item.id }),
  };
});
vi.mock("./TurnSummaryView.tsx", async () => {
  const { createElement } = await import("react");
  return {
    turnSummaryText: () => "",
    TurnSummaryView: ({ item }: { item: TranscriptItem }) =>
      createElement("p", { "data-item": item.id }),
  };
});

const PADDING = 26;
const GROUP_PX = 1000;
const VIEW_PX = 500;

/** `turns` turns of four items each: prompt, a call, the answer, the summary. */
function longTranscript(turns: number, prefix = ""): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const turnId = `turn-${turn}`;
    items.push(
      userItem({ id: `${prefix}user-${turn}`, turnId }),
      toolItem({ id: `${prefix}tool-${turn}`, turnId }),
      assistantItem({ id: `${prefix}assistant-${turn}`, turnId, messageId: `m-${turn}` }),
      summaryItem({ id: `${prefix}summary-${turn}`, turnId }),
    );
  }
  return items;
}

const isLog = (element: Element) => element.getAttribute("role") === "log";
const groupsIn = (log: Element) => Array.from(log.querySelectorAll("[data-first-item]"));

function rect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    width: 800,
    height,
    right: 800,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

/** Lays out every transcript's scrolling area and groups, as described above. */
function installLayout(): () => void {
  const proto = Element.prototype;
  const saved = (["scrollHeight", "clientHeight", "scrollTop"] as const).map(
    (name) => [name, Object.getOwnPropertyDescriptor(proto, name)] as const,
  );
  const rectOf = proto.getBoundingClientRect;
  const tops = new WeakMap<Element, number>();
  const height = (log: Element) => PADDING + groupsIn(log).length * GROUP_PX;
  Object.defineProperty(proto, "scrollHeight", {
    configurable: true,
    get(this: Element) {
      return isLog(this) ? height(this) : 0;
    },
  });
  Object.defineProperty(proto, "clientHeight", {
    configurable: true,
    get(this: Element) {
      return isLog(this) ? VIEW_PX : 0;
    },
  });
  Object.defineProperty(proto, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return tops.get(this) ?? 0;
    },
    set(this: Element, value: number) {
      const max = isLog(this) ? Math.max(0, height(this) - VIEW_PX) : 0;
      tops.set(this, Math.max(0, Math.min(value, max)));
    },
  });
  proto.getBoundingClientRect = function (this: Element) {
    if (isLog(this)) return rect(0, VIEW_PX);
    const log = this.closest('[role="log"]');
    if (log && this.hasAttribute("data-first-item")) {
      const index = groupsIn(log).indexOf(this);
      return rect(PADDING + index * GROUP_PX - log.scrollTop, GROUP_PX);
    }
    return rect(0, 0);
  };
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete (proto as unknown as Record<string, unknown>)[name];
    }
    proto.getBoundingClientRect = rectOf;
  };
}

let uninstall: () => void = () => {};
beforeEach(() => {
  forgetPlaces();
  uninstall = installLayout();
});
afterEach(() => uninstall());

function logOf(container: HTMLElement): HTMLElement {
  const log = container.querySelector<HTMLElement>('[role="log"]');
  if (!log) throw new Error("no transcript");
  return log;
}

function drawn(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-item]")).map(
    (element) => element.getAttribute("data-item") ?? "",
  );
}

/** The top of the group drawn from `itemId`, relative to the view's top edge. */
function groupTop(container: HTMLElement, itemId: string): number {
  const group = container.querySelector(`[data-first-item="${itemId}"]`);
  if (!group) throw new Error(`no group starts at ${itemId}`);
  return group.getBoundingClientRect().top;
}

/** The person scrolls the transcript up to `top`. */
function scrollUp(log: HTMLElement, top: number): void {
  fireEvent.wheel(log, { deltaY: -120 });
  log.scrollTop = top;
  fireEvent.scroll(log);
}

const SIDE_ITEMS = {
  alpha: longTranscript(25, "a-"),
  beta: longTranscript(25, "b-"),
};

type Side = keyof typeof SIDE_ITEMS;

function propsOf(id: Side) {
  return makeProps({ sessionId: id, view: makeView({ sessionId: id, items: SIDE_ITEMS[id] }) });
}

/** Two sides, each keying its transcript by session, as the split view does. */
function Sides(props: { left: Side; right: Side }) {
  return (
    <>
      <section aria-label="Left side">
        <Transcript key={props.left} {...propsOf(props.left)} />
      </section>
      <section aria-label="Right side">
        <Transcript key={props.right} {...propsOf(props.right)} />
      </section>
    </>
  );
}

const atBottom = (log: HTMLElement) => log.scrollTop === log.scrollHeight - log.clientHeight;

describe.each(THEMES)("a transcript shown again (%s)", (theme) => {
  it("comes back where it was left, drawn from there down at once", async () => {
    const items = longTranscript(25);
    const props = makeProps({ view: makeView({ items }) });
    const first = renderInTheme(<Transcript {...props} />, theme);
    await waitFor(() => expect(drawn(first.container)).toHaveLength(items.length));
    const log = logOf(first.container);
    expect(atBottom(log)).toBe(true);

    // Up to the second group (items 25 to 49): its top is 774 px above the view's.
    scrollUp(log, 1800);
    expect(await screen.findByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
    expect(groupTop(first.container, "tool-6")).toBe(-774);
    first.unmount();
    expect(recallPlace("session-1")).toEqual({ itemId: "tool-6", offset: -774 });

    const again = renderInTheme(<Transcript {...props} />, theme);
    // More than the newest rows, so the place is there to go back to.
    expect(drawn(again.container)[0]).toBe("tool-6");
    expect(drawn(again.container).length).toBeGreaterThan(FIRST_ROWS);
    expect(groupTop(again.container, "tool-6")).toBe(-774);
    expect(atBottom(logOf(again.container))).toBe(false);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

    // The older items are drawn above it later: the place holds.
    await waitFor(() => expect(drawn(again.container)).toHaveLength(items.length));
    expect(drawn(again.container)[0]).toBe("user-0");
    expect(groupTop(again.container, "tool-6")).toBe(-774);
  });

  it("lets go of the place once the person scrolls", async () => {
    const items = longTranscript(25);
    const props = makeProps({ view: makeView({ items }) });
    const first = renderInTheme(<Transcript {...props} />, theme);
    await waitFor(() => expect(drawn(first.container)).toHaveLength(items.length));
    scrollUp(logOf(first.container), 1800);
    first.unmount();

    const again = renderInTheme(<Transcript {...props} />, theme);
    const log = logOf(again.container);
    expect(groupTop(again.container, "tool-6")).toBe(-774);
    // The person scrolls a little further up; the older items drawn later leave the view alone.
    scrollUp(log, log.scrollTop - 100);
    const top = log.scrollTop;
    await waitFor(() => expect(drawn(again.container)).toHaveLength(items.length));
    expect(log.scrollTop).toBe(top);
    // Back at the bottom, it follows the newest output again.
    log.scrollTop = log.scrollHeight;
    fireEvent.scroll(log);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
    again.rerender(
      <Transcript
        {...props}
        view={makeView({ items: [...items, ...longTranscript(1, "new-")] })}
      />,
    );
    expect(atBottom(log)).toBe(true);
  });

  it("follows the newest output again when it was left at the bottom", async () => {
    const items = longTranscript(25);
    const first = renderInTheme(
      <Transcript {...makeProps({ view: makeView({ items }) })} />,
      theme,
    );
    await waitFor(() => expect(drawn(first.container)).toHaveLength(items.length));
    expect(atBottom(logOf(first.container))).toBe(true);
    first.unmount();
    expect(recallPlace("session-1")).toBeNull();

    const more = [...items, ...longTranscript(10, "new-")];
    const again = renderInTheme(
      <Transcript {...makeProps({ view: makeView({ items: more }) })} />,
      theme,
    );
    expect(drawn(again.container)).toHaveLength(FIRST_ROWS);
    expect(atBottom(logOf(again.container))).toBe(true);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("keeps each side's place when the sides swap in one commit", async () => {
    const alpha = SIDE_ITEMS.alpha;
    const beta = SIDE_ITEMS.beta;
    const side = (name: string) => screen.getByRole("region", { name });
    const view = renderInTheme(<Sides left="alpha" right="beta" />, theme);
    await waitFor(() => expect(drawn(view.container)).toHaveLength(alpha.length + beta.length));
    scrollUp(logOf(side("Left side")), 2600);
    // Up to the third group (items 50 to 74).
    expect(groupTop(side("Left side"), "a-assistant-12")).toBe(-574);

    view.rerender(<Sides left="beta" right="alpha" />);
    // Alpha, now on the right, is where it was; beta, left at the bottom, is at the bottom.
    expect(groupTop(side("Right side"), "a-assistant-12")).toBe(-574);
    expect(atBottom(logOf(side("Right side")))).toBe(false);
    expect(atBottom(logOf(side("Left side")))).toBe(true);
  });

  it("starts at the newest output when the kept item has gone", async () => {
    const items = longTranscript(25);
    const first = renderInTheme(
      <Transcript {...makeProps({ view: makeView({ items }) })} />,
      theme,
    );
    await waitFor(() => expect(drawn(first.container)).toHaveLength(items.length));
    scrollUp(logOf(first.container), 1800);
    first.unmount();

    // Rewound to before that place: none of the kept items is there any more.
    const rewound = longTranscript(25, "rewound-");
    const again = renderInTheme(
      <Transcript {...makeProps({ view: makeView({ items: rewound }) })} />,
      theme,
    );
    expect(drawn(again.container)).toHaveLength(FIRST_ROWS);
    expect(atBottom(logOf(again.container))).toBe(true);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("waits for the transcript to load before going back", async () => {
    const items = longTranscript(25);
    const props = makeProps({ view: makeView({ items }) });
    const first = renderInTheme(<Transcript {...props} />, theme);
    await waitFor(() => expect(drawn(first.container)).toHaveLength(items.length));
    scrollUp(logOf(first.container), 1800);
    first.unmount();

    const again = render(<Transcript {...props} view={makeView({ items: [], loaded: false })} />);
    // Going away again before it loaded keeps the place for the next time.
    again.unmount();
    expect(recallPlace("session-1")).toEqual({ itemId: "tool-6", offset: -774 });

    const loading = render(<Transcript {...props} view={makeView({ items: [], loaded: false })} />);
    act(() => {
      loading.rerender(<Transcript {...props} />);
    });
    expect(groupTop(loading.container, "tool-6")).toBe(-774);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
  });
});
