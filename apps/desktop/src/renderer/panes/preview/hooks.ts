/**
 * The Preview pane's links to main: the page's state and console, the offers, the launch entries,
 * and the page area's rectangle, which main lays the page over.
 */
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import {
  PREVIEW_CONSOLE_LIMIT,
  type PreviewConsoleEntry,
  type PreviewOffer,
  type PreviewRect,
  type PreviewServersState,
  type PreviewState,
} from "../../../shared/preview.ts";
import { getBridge } from "../../bridge/index.ts";
import { useAppStoreApi } from "../../state/store.ts";

/** The project's page in this window, as main last said. Null until the first answer. */
export function usePreviewState(projectDir: string): PreviewState | null {
  const [state, setState] = useState<PreviewState | null>(null);
  useEffect(() => {
    const preview = getBridge().preview;
    let current = true;
    setState(null);
    const unsubscribe = preview.onState((next) => {
      if (next.projectDir === projectDir) setState(next);
    });
    void preview.state(projectDir).then((first) => {
      if (current) setState((seen) => seen ?? first);
    });
    return () => {
      current = false;
      unsubscribe();
    };
  }, [projectDir]);
  return state;
}

/** The page's console, newest last, at most `PREVIEW_CONSOLE_LIMIT` lines. */
export function usePreviewConsole(projectDir: string): PreviewConsoleEntry[] {
  const [entries, setEntries] = useState<PreviewConsoleEntry[]>([]);
  useEffect(() => {
    const preview = getBridge().preview;
    let current = true;
    setEntries([]);
    const merge = (list: PreviewConsoleEntry[], more: readonly PreviewConsoleEntry[]) => {
      const last = list.at(-1)?.id ?? 0;
      const fresh = more.filter((entry) => entry.id > last);
      if (fresh.length === 0) return list;
      const next = [...list, ...fresh];
      return next.length > PREVIEW_CONSOLE_LIMIT ? next.slice(-PREVIEW_CONSOLE_LIMIT) : next;
    };
    const unsubscribe = preview.onConsole((event) => {
      if (event.projectDir !== projectDir) return;
      setEntries((list) => merge(event.reset ? [] : list, event.entries));
    });
    void preview.console(projectDir).then((first) => {
      if (!current) return;
      setEntries((list) => {
        const before = first.filter(
          (entry) => entry.id < (list[0]?.id ?? Number.POSITIVE_INFINITY),
        );
        return merge(before, list);
      });
    });
    return () => {
      current = false;
      unsubscribe();
    };
  }, [projectDir]);
  return entries;
}

/** Every offer main holds (the pane picks its project's). */
export function usePreviewOffers(): PreviewOffer[] {
  const [offers, setOffers] = useState<PreviewOffer[]>([]);
  useEffect(() => {
    const preview = getBridge().preview;
    let current = true;
    let heard = false;
    const unsubscribe = preview.onOffers((next) => {
      heard = true;
      setOffers(next);
    });
    void preview.offers().then((first) => {
      if (current && !heard) setOffers(first);
    });
    return () => {
      current = false;
      unsubscribe();
    };
  }, []);
  return offers;
}

/** The project's launch entries; read again when main says they changed, or a trust dialog closes. */
export function usePreviewServers(projectDir: string): {
  state: PreviewServersState | null;
  refresh(): void;
} {
  const [state, setState] = useState<PreviewServersState | null>(null);
  const store = useAppStoreApi();
  const ask = useRef(0);
  const refresh = useCallback(() => {
    const id = ++ask.current;
    void getBridge()
      .preview.servers(projectDir)
      .then((next) => {
        if (id === ask.current) setState(next);
      })
      .catch(() => {});
  }, [projectDir]);
  useEffect(() => {
    setState(null);
    refresh();
    const unsubscribe = getBridge().preview.onServersChanged((changed) => {
      if (changed === projectDir) refresh();
    });
    // An approval given in the trust dialog changes what can start.
    const unwatch = store.subscribe((next, previous) => {
      if (previous.trustReview !== null && next.trustReview === null) refresh();
    });
    return () => {
      unsubscribe();
      unwatch();
    };
  }, [projectDir, refresh, store]);
  return { state, refresh };
}

/**
 * Whether anything of the app's own drawn over the page area (a dialog, the palette, a menu)
 * covers part of it: main's view would hide it, so the page is hidden instead. Tooltips do not
 * count. Only what the app puts beside its root (dialogs and menus go to `document.body`) can lie
 * over the pane; the root, which holds the page area, does not count.
 */
export function isPageCovered(area: DOMRect, page: Element): boolean {
  for (const child of Array.from(page.ownerDocument.body.children)) {
    if (child.contains(page) || child.tagName === "SCRIPT" || child.tagName === "STYLE") continue;
    if (
      child.querySelector('[role="tooltip"]') !== null ||
      child.getAttribute("role") === "tooltip"
    ) {
      continue;
    }
    const elements = [child, ...Array.from(child.querySelectorAll("*")).slice(0, 400)];
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;
      const overlaps =
        rect.left < area.right &&
        rect.right > area.left &&
        rect.top < area.bottom &&
        rect.bottom > area.top;
      if (overlaps) return true;
    }
  }
  return false;
}

const MEASURE_MS = 250;

/**
 * Tells main where the page area is while the page should show, and null otherwise: when it
 * should not, when something covers it, and when the pane goes away.
 */
export function usePageBounds(
  ref: RefObject<HTMLElement | null>,
  projectDir: string,
  show: boolean,
): void {
  const last = useRef<string | null>(null);
  useEffect(() => {
    const preview = getBridge().preview;
    const send = (rect: PreviewRect | null) => {
      const key = `${projectDir} ${JSON.stringify(rect)}`;
      if (key === last.current) return;
      last.current = key;
      preview.setBounds(projectDir, rect);
    };
    if (!show) {
      send(null);
      return;
    }
    const measure = () => {
      const element = ref.current;
      if (!element || document.visibilityState === "hidden") return send(null);
      const area = element.getBoundingClientRect();
      if (area.width < 1 || area.height < 1 || isPageCovered(area, element)) return send(null);
      send({ x: area.x, y: area.y, width: area.width, height: area.height });
    };
    measure();
    const frame = () => requestAnimationFrame(measure);
    const resize = new ResizeObserver(frame);
    if (ref.current) resize.observe(ref.current);
    // A dialog or menu opening or closing: once now, and again once it has been placed.
    const portals = new MutationObserver(() => {
      frame();
      setTimeout(measure, 60);
    });
    portals.observe(document.body, { childList: true });
    window.addEventListener("resize", frame);
    document.addEventListener("visibilitychange", frame);
    // Some moves change neither the area's size nor the page's elements (the window's width).
    const timer = setInterval(measure, MEASURE_MS);
    return () => {
      resize.disconnect();
      portals.disconnect();
      window.removeEventListener("resize", frame);
      document.removeEventListener("visibilitychange", frame);
      clearInterval(timer);
      send(null);
    };
  }, [ref, projectDir, show]);
}
