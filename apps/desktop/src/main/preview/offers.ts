/**
 * Offers: servers that commands started, for the Preview pane to offer ("Open
 * http://localhost:5173 from `npm run dev`"). Nothing here ever opens a page.
 *
 * A candidate is a loopback address with a port that a command printed: a background command of
 * the agent's (the window reads its output and reports it) or a terminal's shell (main reads its
 * output here). Before it is offered, `lsof` must show the port listened on by a process of the
 * command's own tree: the terminal's shell, or for background commands the app itself (the
 * engine host is the app's child). When lsof cannot answer (missing, timed out, too much output),
 * a background command's address is offered marked as not confirmed; a terminal's never is, since
 * anything printed there (a README, a log) could name a port. Offers are checked again every few
 * seconds and go when the port is no longer listened on, or when their command or terminal ends.
 */
import { randomUUID } from "node:crypto";
import type { Unsubscribe } from "../../shared/bridge.ts";
import {
  createUrlScanner,
  type DetectedServer,
  findLoopbackUrls,
  type PreviewCandidate,
  type PreviewOffer,
  type PreviewTaskEnded,
  type UrlScanner,
} from "../../shared/preview.ts";
import { listenerFor, type PortProbe } from "./ports.ts";

export interface OfferServiceOptions {
  probe: PortProbe;
  /** The app's own process: every background command descends from it. */
  appPid: number;
  /** A terminal's session and shell, the first time its output is read. */
  terminalOwner?: (terminalId: string) => { sessionId: string; pid: number } | null;
  log: (message: string) => void;
  now?: () => number;
  /** How often a waiting candidate is checked, and how many times. */
  retryMs?: number;
  retries?: number;
  /** How often standing offers are checked again. */
  recheckMs?: number;
}

export interface OfferService {
  list(): PreviewOffer[];
  /** A background command printed an address. */
  report(candidate: PreviewCandidate): void;
  taskEnded(input: PreviewTaskEnded): void;
  /** A terminal opened: its output is read from now on. */
  terminalOpened(terminalId: string, sessionId: string, shellPid: number): void;
  terminalData(terminalId: string, data: string): void;
  terminalExited(terminalId: string): void;
  dismiss(offerId: string): void;
  onChange(listener: (offers: PreviewOffer[]) => void): Unsubscribe;
  dispose(): void;
}

interface Pending {
  key: string;
  candidate: Omit<PreviewOffer, "id" | "confirmed" | "at">;
  root: number;
  tries: number;
}

interface TerminalWatch {
  sessionId: string;
  shellPid: number;
  scanner: UrlScanner;
}

const MAX_OFFERS = 50;
const MAX_LABEL = 200;

function cut(label: string): string {
  const line = label.replace(/\s+/g, " ").trim();
  return line.length > MAX_LABEL ? `${line.slice(0, MAX_LABEL - 1)}…` : line;
}

export function createOfferService(options: OfferServiceOptions): OfferService {
  const { probe, log } = options;
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? 500;
  const retries = options.retries ?? 20;
  const recheckMs = options.recheckMs ?? 5000;
  const offers = new Map<string, PreviewOffer & { key: string; root: number }>();
  const pending = new Map<string, Pending>();
  const terminals = new Map<string, TerminalWatch>();
  const listeners = new Set<(offers: PreviewOffer[]) => void>();
  const dismissed = new Set<string>();
  let retryTimer: NodeJS.Timeout | null = null;
  let recheckTimer: NodeJS.Timeout | null = null;
  let checking = false;
  let disposed = false;

  const keyOf = (source: string, sourceId: string, port: number) => `${source}:${sourceId}:${port}`;

  function list(): PreviewOffer[] {
    return [...offers.values()].map(({ key: _key, root: _root, ...offer }) => offer);
  }

  function changed(): void {
    const value = list();
    for (const listener of listeners) {
      try {
        listener(value);
      } catch (error) {
        log(`An offers listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  function schedule(): void {
    if (disposed) return;
    if (pending.size > 0 && retryTimer === null) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void check();
      }, retryMs);
      retryTimer.unref?.();
    }
    if (offers.size > 0 && recheckTimer === null) {
      recheckTimer = setTimeout(() => {
        recheckTimer = null;
        void check();
      }, recheckMs);
      recheckTimer.unref?.();
    }
  }

  /** One look at the ports for every waiting candidate and standing offer. */
  async function check(): Promise<void> {
    if (checking || disposed) return;
    checking = true;
    let touched = false;
    try {
      const snapshot = await probe.snapshot();
      for (const item of [...pending.values()]) {
        if (!pending.has(item.key)) continue;
        if (snapshot === null) {
          if (item.candidate.source === "terminal") {
            // Only lsof can tie a terminal's address to its shell: wait for it, then give up.
            item.tries += 1;
            if (item.tries >= retries) pending.delete(item.key);
            continue;
          }
          // A background command's: offer it, marked as not confirmed.
          pending.delete(item.key);
          touched = add(item, false) || touched;
          continue;
        }
        const found = listenerFor(snapshot, item.candidate.port, item.root);
        if (found.kind === "yes") {
          pending.delete(item.key);
          const label =
            item.candidate.source === "terminal" && found.listener.command !== ""
              ? found.listener.command
              : item.candidate.label;
          touched = add({ ...item, candidate: { ...item.candidate, label } }, true) || touched;
        } else if (found.kind === "other" || item.tries + 1 >= retries) {
          // Another program's port, or nothing came to listen: no offer.
          pending.delete(item.key);
        } else {
          item.tries += 1;
        }
      }
      if (snapshot !== null) {
        for (const offer of [...offers.values()]) {
          if (!offer.confirmed) continue;
          if (listenerFor(snapshot, offer.port, offer.root).kind !== "yes") {
            offers.delete(offer.id);
            touched = true;
          }
        }
      }
    } catch (error) {
      log(`Checking ports failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      checking = false;
    }
    if (touched) changed();
    schedule();
  }

  function add(item: Pending, confirmed: boolean): boolean {
    if ([...offers.values()].some((offer) => offer.key === item.key)) return false;
    if (offers.size >= MAX_OFFERS) {
      const oldest = [...offers.values()].sort((a, b) => a.at - b.at)[0];
      if (oldest) offers.delete(oldest.id);
    }
    const id = randomUUID();
    offers.set(id, { ...item.candidate, id, confirmed, at: now(), key: item.key, root: item.root });
    return true;
  }

  function consider(candidate: Omit<PreviewOffer, "id" | "confirmed" | "at">, root: number): void {
    const key = keyOf(candidate.source, candidate.sourceId, candidate.port);
    if (dismissed.has(key) || pending.has(key)) return;
    if ([...offers.values()].some((offer) => offer.key === key)) return;
    pending.set(key, { key, candidate, root, tries: 0 });
    void check();
  }

  function removeWhere(test: (offer: PreviewOffer) => boolean): void {
    let touched = false;
    for (const offer of [...offers.values()]) {
      if (test(offer)) {
        offers.delete(offer.id);
        touched = true;
      }
    }
    for (const item of [...pending.values()]) {
      if (test({ ...item.candidate, id: "", confirmed: false, at: 0 })) pending.delete(item.key);
    }
    if (touched) changed();
  }

  function fromServer(
    server: DetectedServer,
    source: PreviewOffer["source"],
    sourceId: string,
    sessionId: string,
    label: string,
  ): Omit<PreviewOffer, "id" | "confirmed" | "at"> {
    return { url: server.url, port: server.port, sessionId, source, sourceId, label: cut(label) };
  }

  return {
    list,

    report(candidate) {
      // The window found it; main reads the address again rather than trust it.
      const [server] = findLoopbackUrls(candidate.url);
      if (!server) return;
      consider(
        fromServer(server, "background", candidate.taskId, candidate.sessionId, candidate.label),
        options.appPid,
      );
    },

    taskEnded({ sessionId, taskId }) {
      removeWhere(
        (offer) =>
          offer.source === "background" &&
          offer.sourceId === taskId &&
          offer.sessionId === sessionId,
      );
    },

    terminalOpened(terminalId, sessionId, shellPid) {
      terminals.set(terminalId, {
        sessionId,
        shellPid,
        scanner: createUrlScanner({ terminal: true }),
      });
    },

    terminalData(terminalId, data) {
      let watch = terminals.get(terminalId);
      if (!watch) {
        const owner = options.terminalOwner?.(terminalId) ?? null;
        if (owner === null) return;
        watch = {
          sessionId: owner.sessionId,
          shellPid: owner.pid,
          scanner: createUrlScanner({ terminal: true }),
        };
        terminals.set(terminalId, watch);
      }
      for (const server of watch.scanner.push(data)) {
        consider(fromServer(server, "terminal", terminalId, watch.sessionId, ""), watch.shellPid);
      }
    },

    terminalExited(terminalId) {
      terminals.delete(terminalId);
      removeWhere((offer) => offer.source === "terminal" && offer.sourceId === terminalId);
    },

    dismiss(offerId) {
      const offer = offers.get(offerId);
      if (!offer) return;
      offers.delete(offerId);
      dismissed.add(offer.key);
      changed();
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      disposed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      if (recheckTimer !== null) clearTimeout(recheckTimer);
      offers.clear();
      pending.clear();
      terminals.clear();
      listeners.clear();
    },
  };
}
