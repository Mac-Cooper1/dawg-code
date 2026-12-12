/**
 * The Preview pane without main: pages that are only addresses, a console tests write to, offers
 * and launch entries tests set. Navigation follows the same rule main applies (shared/preview.ts),
 * so a refused address is refused here too. Nothing is ever loaded. Round 9: a page is a
 * session's (its project's cookies aside); the agent's preview tools answer what tests set.
 */
import type { PreviewAction, PreviewActionResult } from "@dawg/protocol";
import type { DawgBridge } from "../../shared/bridge.ts";
import {
  PREVIEW_CONSOLE_LIMIT,
  PreviewAgentInputSchema,
  PreviewBoundsInputSchema,
  type PreviewCandidate,
  PreviewCandidateSchema,
  type PreviewConsoleEntry,
  type PreviewConsoleEvent,
  type PreviewConsoleLevel,
  PreviewNavigateInputSchema,
  type PreviewOffer,
  type PreviewPage,
  PreviewPageSchema,
  type PreviewRect,
  type PreviewServerInfo,
  type PreviewServerInput,
  PreviewServerInputSchema,
  PreviewServersInputSchema,
  PreviewSizeInputSchema,
  type PreviewStartResult,
  type PreviewState,
  type PreviewTaskEnded,
  PreviewTaskEndedSchema,
  previewNavigation,
} from "../../shared/preview.ts";
import { validate } from "./validate.ts";

export interface FakePreview {
  readonly api: DawgBridge["preview"];
  /** The last rectangle the pane reported for each session's page (null: hidden). */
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
  /** Round 9: what the agent's preview tools asked, and the projects whose site data was cleared. */
  readonly acted: { sessionId: string; folder: string; action: PreviewAction }[];
  readonly cleared: string[];
  /** A console line from the session's page. */
  log(
    sessionId: string,
    level: PreviewConsoleLevel,
    text: string,
    source?: string,
    line?: number,
  ): void;
  setOffers(offers: PreviewOffer[]): void;
  /** A folder's launch entries (the project's, or a worktree's), and what starting each answers. */
  setServers(
    folder: string,
    servers: PreviewServerInfo[],
    results?: Record<string, PreviewStartResult>,
    problems?: string[],
  ): void;
  /** Changes a session's page's state as main would (a notice, a title). */
  setState(sessionId: string, patch: Partial<PreviewState>): void;
  /** Round 9: what the agent's next preview tool call answers (else a plain "Done."). */
  answerNext(result: PreviewActionResult): void;
  /** Round 9: the still image the pane shows while something covers the page. */
  setStill(dataUrl: string | null): void;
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
  const acted: FakePreview["acted"] = [];
  const cleared: string[] = [];
  const answers: PreviewActionResult[] = [];
  let still: string | null = null;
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
  const serverListeners = new Set<(folder: string) => void>();

  function subscribe<T>(set: Set<T>, listener: T) {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  function page(at: PreviewPage | string): Page {
    const sessionId = typeof at === "string" ? at : at.sessionId;
    let found = pages.get(sessionId);
    if (!found) {
      found = {
        state: {
          sessionId,
          projectDir: typeof at === "string" ? "/" : at.projectDir,
          url: null,
          title: "",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          notice: null,
          size: "desktop",
        },
        history: [],
        index: -1,
        console: [],
      };
      pages.set(sessionId, found);
    } else if (typeof at !== "string") {
      found.state.projectDir = at.projectDir;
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

  function push(sessionId: string, entry: Omit<PreviewConsoleEntry, "id">): void {
    const target = page(sessionId);
    const full = { ...entry, id: nextId++ };
    target.console.push(full);
    if (target.console.length > PREVIEW_CONSOLE_LIMIT) target.console.shift();
    const { projectDir } = target.state;
    for (const listener of [...consoleListeners]) {
      listener({ sessionId, projectDir, reset: false, entries: [full] });
    }
  }

  function go(sessionId: string, url: string): void {
    const target = page(sessionId);
    target.state.notice = null;
    push(sessionId, {
      kind: "navigation",
      level: "info",
      text: url,
      source: "",
      line: 0,
      at: Date.now(),
    });
  }

  function navigate(at: PreviewPage, url: string): PreviewState {
    const target = page(at);
    const verdict = previewNavigation(url, "main");
    if (!verdict.allowed) {
      target.state.notice = { kind: "refused", url, text: verdict.reason };
      return publish(target);
    }
    navigations.push(url);
    target.history = [...target.history.slice(0, target.index + 1), url];
    target.index = target.history.length - 1;
    go(at.sessionId, url);
    return publish(target);
  }

  const checked = (input: unknown) => validate(PreviewPageSchema, input, "page");

  const api: DawgBridge["preview"] = {
    state: async (input) => ({ ...page(checked(input)).state }),
    setBounds: (at, rect) => {
      const valid = validate(PreviewBoundsInputSchema, { page: at, rect }, "bounds");
      bounds.set(valid.page.sessionId, valid.rect);
    },
    navigate: async (input) => {
      const valid = validate(PreviewNavigateInputSchema, input, "address");
      return navigate(valid.page, valid.url);
    },
    reload: async (input) => {
      const target = page(checked(input));
      const url = target.history[target.index];
      if (url !== undefined) navigations.push(url);
    },
    back: async (input) => {
      const at = checked(input);
      const target = page(at);
      if (target.index <= 0) return;
      target.index -= 1;
      go(at.sessionId, target.history[target.index] ?? "");
      publish(target);
    },
    forward: async (input) => {
      const at = checked(input);
      const target = page(at);
      if (target.index >= target.history.length - 1) return;
      target.index += 1;
      go(at.sessionId, target.history[target.index] ?? "");
      publish(target);
    },
    showDevtools: async (input) => {
      devtoolsShown.push(checked(input).sessionId);
    },
    dismissNotice: async (input) => {
      const target = page(checked(input));
      target.state.notice = null;
      publish(target);
    },
    console: async (input) => [...page(checked(input)).console],
    clearConsole: async (input) => {
      const at = checked(input);
      page(at).console = [];
      for (const listener of [...consoleListeners])
        listener({ sessionId: at.sessionId, projectDir: at.projectDir, reset: true, entries: [] });
    },
    act: async (input) => {
      const valid = validate(PreviewAgentInputSchema, input, "preview request");
      acted.push({ sessionId: valid.page.sessionId, folder: valid.folder, action: valid.action });
      const answer = answers.shift();
      if (answer) return answer;
      if (valid.action.kind === "navigate") navigate(valid.page, valid.action.url);
      const url = page(valid.page).state.url;
      return {
        ok: true,
        note: "Done.",
        content: null,
        image: null,
        page: url === null ? null : { url, title: page(valid.page).state.title },
        cursor: null,
      };
    },
    still: async (input) => {
      checked(input);
      return still;
    },
    clearData: async (input) => {
      cleared.push(checked(input).projectDir);
    },
    setSize: async (input) => {
      const valid = validate(PreviewSizeInputSchema, input, "size");
      const target = page(valid.page);
      target.state.size = valid.size;
      return publish(target);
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
    servers: async (input) => {
      const valid = validate(PreviewServersInputSchema, input, "project");
      const folder = valid.folder ?? valid.projectDir;
      const set = servers.get(folder);
      return {
        projectDir: valid.projectDir,
        folder,
        servers: [...(set?.servers ?? [])],
        problems: [...(set?.problems ?? [])],
      };
    },
    onServersChanged: (listener) => subscribe(serverListeners, listener),
    startServer: async (input) => {
      const valid = validate(PreviewServerInputSchema, input, "server");
      started.push(valid);
      const folder = valid.folder ?? valid.projectDir;
      const set = servers.get(folder);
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
        for (const listener of [...serverListeners]) listener(folder);
      }
      return result;
    },
    stopServer: async (input) => {
      const valid = validate(PreviewServerInputSchema, input, "server");
      stopped.push(valid);
      const folder = valid.folder ?? valid.projectDir;
      const set = servers.get(folder);
      if (!set) return;
      set.servers = set.servers.map((server) =>
        server.name === valid.name ? { ...server, status: "stopped" } : server,
      );
      for (const listener of [...serverListeners]) listener(folder);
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
    acted,
    cleared,
    log(sessionId, level, text, source = "", line = 0) {
      push(sessionId, { kind: "message", level, text, source, line, at: Date.now() });
    },
    setOffers(next) {
      offers = [...next];
      for (const listener of [...offerListeners]) listener([...offers]);
    },
    setServers(folder, list, results = {}, problems = []) {
      servers.set(folder, { servers: [...list], results, problems });
      for (const listener of [...serverListeners]) listener(folder);
    },
    setState(sessionId, patch) {
      const target = page(sessionId);
      target.state = { ...target.state, ...patch };
      for (const listener of [...stateListeners]) listener({ ...target.state });
    },
    answerNext(result) {
      answers.push(result);
    },
    setStill(dataUrl) {
      still = dataUrl;
    },
  };
}
