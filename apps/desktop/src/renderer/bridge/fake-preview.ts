/**
 * The Preview pane without main: pages that are only addresses, a console tests write to, offers
 * and launch entries tests set. Navigation follows the same rule main applies (shared/preview.ts),
 * so a refused address is refused here too. Nothing is ever loaded.
 */
import type { DawgBridge } from "../../shared/bridge.ts";
import {
  PREVIEW_CONSOLE_LIMIT,
  PreviewBoundsInputSchema,
  type PreviewCandidate,
  PreviewCandidateSchema,
  type PreviewConsoleEntry,
  type PreviewConsoleEvent,
  type PreviewConsoleLevel,
  PreviewNavigateInputSchema,
  type PreviewOffer,
  type PreviewRect,
  type PreviewServerInfo,
  type PreviewServerInput,
  PreviewServerInputSchema,
  type PreviewStartResult,
  type PreviewState,
  type PreviewTaskEnded,
  PreviewTaskEndedSchema,
  previewNavigation,
} from "../../shared/preview.ts";
import { validate } from "./validate.ts";

export interface FakePreview {
  readonly api: DawgBridge["preview"];
  /** The last rectangle the pane reported for each project (null: hidden). */
  readonly bounds: ReadonlyMap<string, PreviewRect | null>;
  /** Every address opened, in order. */
  readonly navigations: string[];
  /** What the window reported from background commands' output, and the commands that ended. */
  readonly reported: PreviewCandidate[];
  readonly ended: PreviewTaskEnded[];
  /** Servers started and stopped, by name. */
  readonly started: PreviewServerInput[];
  readonly stopped: PreviewServerInput[];
  readonly devtoolsShown: string[];
  /** A console line from the project's page. */
  log(
    projectDir: string,
    level: PreviewConsoleLevel,
    text: string,
    source?: string,
    line?: number,
  ): void;
  setOffers(offers: PreviewOffer[]): void;
  /** The project's launch entries, and what starting each answers. */
  setServers(
    projectDir: string,
    servers: PreviewServerInfo[],
    results?: Record<string, PreviewStartResult>,
    problems?: string[],
  ): void;
  /** Changes a page's state as main would (a notice, a title). */
  setState(projectDir: string, patch: Partial<PreviewState>): void;
}

interface Page {
  state: PreviewState;
  history: string[];
  index: number;
  console: PreviewConsoleEntry[];
}

export function createFakePreview(): FakePreview {
  const pages = new Map<string, Page>();
  const bounds = new Map<string, PreviewRect | null>();
  const navigations: string[] = [];
  const reported: PreviewCandidate[] = [];
  const ended: PreviewTaskEnded[] = [];
  const started: PreviewServerInput[] = [];
  const stopped: PreviewServerInput[] = [];
  const devtoolsShown: string[] = [];
  const servers = new Map<
    string,
    {
      servers: PreviewServerInfo[];
      results: Record<string, PreviewStartResult>;
      problems: string[];
    }
  >();
  let offers: PreviewOffer[] = [];
  let nextId = 1;
  const stateListeners = new Set<(state: PreviewState) => void>();
  const consoleListeners = new Set<(event: PreviewConsoleEvent) => void>();
  const offerListeners = new Set<(offers: PreviewOffer[]) => void>();
  const serverListeners = new Set<(projectDir: string) => void>();

  function subscribe<T>(set: Set<T>, listener: T) {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  function page(projectDir: string): Page {
    let found = pages.get(projectDir);
    if (!found) {
      found = {
        state: {
          projectDir,
          url: null,
          title: "",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          notice: null,
        },
        history: [],
        index: -1,
        console: [],
      };
      pages.set(projectDir, found);
    }
    return found;
  }

  function publish(target: Page): PreviewState {
    target.state = {
      ...target.state,
      url: target.history[target.index] ?? null,
      canGoBack: target.index > 0,
      canGoForward: target.index < target.history.length - 1,
    };
    for (const listener of [...stateListeners]) listener({ ...target.state });
    return { ...target.state };
  }

  function push(projectDir: string, entry: Omit<PreviewConsoleEntry, "id">): void {
    const target = page(projectDir);
    const full = { ...entry, id: nextId++ };
    target.console.push(full);
    if (target.console.length > PREVIEW_CONSOLE_LIMIT) target.console.shift();
    for (const listener of [...consoleListeners]) {
      listener({ projectDir, reset: false, entries: [full] });
    }
  }

  function go(projectDir: string, url: string): void {
    const target = page(projectDir);
    target.state.notice = null;
    push(projectDir, {
      kind: "navigation",
      level: "info",
      text: url,
      source: "",
      line: 0,
      at: Date.now(),
    });
  }

  const api: DawgBridge["preview"] = {
    state: async (projectDir) => ({ ...page(projectDir).state }),
    setBounds: (projectDir, rect) => {
      const valid = validate(PreviewBoundsInputSchema, { projectDir, rect }, "bounds");
      bounds.set(valid.projectDir, valid.rect);
    },
    navigate: async (input) => {
      const valid = validate(PreviewNavigateInputSchema, input, "address");
      const target = page(valid.projectDir);
      const verdict = previewNavigation(valid.url, "main");
      if (!verdict.allowed) {
        target.state.notice = { kind: "refused", url: valid.url, text: verdict.reason };
        return publish(target);
      }
      navigations.push(valid.url);
      target.history = [...target.history.slice(0, target.index + 1), valid.url];
      target.index = target.history.length - 1;
      go(valid.projectDir, valid.url);
      return publish(target);
    },
    reload: async (projectDir) => {
      const target = page(projectDir);
      const url = target.history[target.index];
      if (url !== undefined) navigations.push(url);
    },
    back: async (projectDir) => {
      const target = page(projectDir);
      if (target.index <= 0) return;
      target.index -= 1;
      go(projectDir, target.history[target.index] ?? "");
      publish(target);
    },
    forward: async (projectDir) => {
      const target = page(projectDir);
      if (target.index >= target.history.length - 1) return;
      target.index += 1;
      go(projectDir, target.history[target.index] ?? "");
      publish(target);
    },
    showDevtools: async (projectDir) => {
      devtoolsShown.push(projectDir);
    },
    dismissNotice: async (projectDir) => {
      const target = page(projectDir);
      target.state.notice = null;
      publish(target);
    },
    console: async (projectDir) => [...page(projectDir).console],
    clearConsole: async (projectDir) => {
      page(projectDir).console = [];
      for (const listener of [...consoleListeners])
        listener({ projectDir, reset: true, entries: [] });
    },
    onState: (listener) => subscribe(stateListeners, listener),
    onConsole: (listener) => subscribe(consoleListeners, listener),
    offers: async () => [...offers],
    onOffers: (listener) => subscribe(offerListeners, listener),
    report: (candidate) => {
      reported.push(validate(PreviewCandidateSchema, candidate, "server"));
    },
    taskEnded: (input) => {
      const valid = validate(PreviewTaskEndedSchema, input, "command");
      ended.push(valid);
      const before = offers.length;
      offers = offers.filter(
        (offer) =>
          !(
            offer.source === "background" &&
            offer.sourceId === valid.taskId &&
            offer.sessionId === valid.sessionId
          ),
      );
      if (offers.length !== before)
        for (const listener of [...offerListeners]) listener([...offers]);
    },
    dismissOffer: async (offerId) => {
      offers = offers.filter((offer) => offer.id !== offerId);
      for (const listener of [...offerListeners]) listener([...offers]);
    },
    servers: async (projectDir) => {
      const set = servers.get(projectDir);
      return {
        projectDir,
        servers: [...(set?.servers ?? [])],
        problems: [...(set?.problems ?? [])],
      };
    },
    onServersChanged: (listener) => subscribe(serverListeners, listener),
    startServer: async (input) => {
      const valid = validate(PreviewServerInputSchema, input, "server");
      started.push(valid);
      const set = servers.get(valid.projectDir);
      const info = set?.servers.find((server) => server.name === valid.name);
      const result =
        set?.results[valid.name] ??
        (info
          ? ({ ok: true, url: info.url } as const)
          : ({
              ok: false,
              reason: "invalid",
              message: `There is no preview server named "${valid.name}".`,
            } as const));
      if (result.ok && info && info.command !== null && set) {
        set.servers = set.servers.map((server) =>
          server.name === valid.name ? { ...server, status: "running", url: result.url } : server,
        );
        for (const listener of [...serverListeners]) listener(valid.projectDir);
      }
      return result;
    },
    stopServer: async (input) => {
      const valid = validate(PreviewServerInputSchema, input, "server");
      stopped.push(valid);
      const set = servers.get(valid.projectDir);
      if (!set) return;
      set.servers = set.servers.map((server) =>
        server.name === valid.name ? { ...server, status: "stopped" } : server,
      );
      for (const listener of [...serverListeners]) listener(valid.projectDir);
    },
  };

  return {
    api,
    bounds,
    navigations,
    reported,
    ended,
    started,
    stopped,
    devtoolsShown,
    log(projectDir, level, text, source = "", line = 0) {
      push(projectDir, { kind: "message", level, text, source, line, at: Date.now() });
    },
    setOffers(next) {
      offers = [...next];
      for (const listener of [...offerListeners]) listener([...offers]);
    },
    setServers(projectDir, list, results = {}, problems = []) {
      servers.set(projectDir, { servers: [...list], results, problems });
      for (const listener of [...serverListeners]) listener(projectDir);
    },
    setState(projectDir, patch) {
      const target = page(projectDir);
      target.state = { ...target.state, ...patch };
      for (const listener of [...stateListeners]) listener({ ...target.state });
    },
  };
}
