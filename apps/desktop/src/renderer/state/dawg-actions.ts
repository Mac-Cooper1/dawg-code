/**
 * What the Dawgs tab does (Phase 6, milestone 4): its requests to the engine, its forms, and
 * keeping the tab in step with the roster. The pure part is dawgs.ts.
 *
 * - The window watches the roster from the moment it connects, so the switch can say who needs the
 *   person from either side. Looking writes nothing and runs nothing.
 * - A dawg's chat is opened when its Chat view shows, and not before: `follow` looks at where the tab
 *   is after every change and asks for what that place needs (the chat, the instructions).
 * - A refusal stays in the form it is about, in the engine's words. Everything else that fails is a
 *   notice, as it is for sessions.
 */
import {
  type DawgChatChoice,
  type DawgFrom,
  type DawgGrant,
  type DawgMode,
  DawgPictureInputSchema,
  type DawgProposalAnswer,
  type DawgRunBudgetsChange,
  type DawgRunInfo,
  dawgNotTrashed,
  ErrorCodes,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type PermissionResponse,
  type RosterEvent,
  RpcError,
  refusedDawgField,
  type SessionId,
  type SessionSnapshot,
  visibleText,
} from "@dawg/protocol";
import { GROUP_WORDS } from "../dawgs/group-words.ts";
import { REPORT_WORDS } from "../dawgs/report-words.ts";
import { dayOf, timeOf, titleOf } from "../dawgs/run-format.ts";
import { WORDS } from "../dawgs/words.ts";
import { type ActivityActions, createActivityRuntime } from "./dawg-activity.ts";
import {
  createGroupRuntime,
  type GroupActions,
  groupAsking,
  groupOfSession,
} from "./dawg-groups.ts";
import { createJobsRuntime, type JobsActions } from "./dawg-jobs.ts";
import { createMemoryRuntime, type MemoryActions } from "./dawg-memory.ts";
import { createWorkspaceRuntime, type WorkspaceActions } from "./dawg-workspace.ts";
import {
  applyDawg,
  applyList,
  applyRosterEvent,
  changedFields,
  changedGrants,
  createFields,
  type DawgFields,
  type DawgPage,
  type DawgPlace,
  type DawgsState,
  emptyForm,
  type GrantChange,
  type GrantStep,
  type ImportingDawg,
  imageKey,
  isFormTouched,
  keptOrder,
  movedTo,
  type NewDawgForm,
  nameOf,
  type Refusal,
  rosterOrder,
  withCopy,
  withEdit,
  withGrantEdit,
  withoutGrantStep,
  withStartingRole,
} from "./dawgs.ts";
import type { AppStore, AttachedQuote, Layout, Notice } from "./types.ts";

/** What the person changes in the form for a new dawg. */
export type NewDawgChange = Partial<DawgFields & Pick<NewDawgForm, "handle" | "more">>;

export interface DawgActions
  extends MemoryActions,
    ActivityActions,
    GroupActions,
    JobsActions,
    WorkspaceActions {
  /**
   * Milestone 15: opens a job's last run in Activity, kept with the dawg's runs when the list
   * Activity read does not reach back to it.
   */
  openJobRun(dawgId: string, run: DawgRunInfo): void;
  /**
   * Milestone 13: a dawg's own limits on its runs (`dawg.update`'s `budgets`): null puts one back
   * to the default. Resolves with the engine's words when it refused, else null.
   */
  setDawgBudgets(dawgId: string, change: DawgRunBudgetsChange): Promise<string | null>;
  /**
   * Milestone 13 (review): gives, from a run's report, what would let an unanswered ask through
   * from now on (`dawg.grant`, checked by the engine as About's are). The engine's words when it
   * refused, else null.
   */
  grantFromReport(dawgId: string, grant: DawgGrant): Promise<string | null>;
  /**
   * Milestone 13 (review): opens a new chat of the dawg with the run's report in its message
   * field, for the person to go on from.
   */
  continueRunInChat(dawgId: string, runId: string): void;
  /** Milestone 13 (review): reads a dawg's own limits and grants, for its Activity's card. */
  readDawgDetails(dawgId: string): void;
  /** Shows a dawg's page (the Dawgs side comes forward). Its chat is opened with the Chat view. */
  openDawg(dawgId: string, page?: DawgPage): void;
  showAllDawgs(): void;
  /**
   * Shows the form for a new dawg, with a starting role or a copy in it when one is given. What the
   * person typed earlier and left is still there when none is.
   */
  newDawg(from?: DawgFrom): Promise<void>;
  changeNewDawg(change: NewDawgChange): void;
  /** Picks a starting role or a dawg to copy in the form; null goes back to one's own role. */
  startNewDawgFrom(from: DawgFrom | null): Promise<void>;
  cancelNewDawg(): void;
  /** Makes the dawg (`dawg.create`) and opens its page. A refusal stays in the form. */
  makeDawg(): Promise<void>;
  searchDawgs(query: string): void;
  /** Moves a dawg to a place in the roster, counted without it, and keeps the order. */
  moveDawg(dawgId: string, place: number): Promise<void>;
  setDawgMode(dawgId: string, mode: DawgMode): Promise<void>;
  setDawgPaused(dawgId: string, paused: boolean): Promise<void>;
  /**
   * Deletes a dawg and its folder, once the person has confirmed: to the Trash, or for good when
   * asked. False when it failed. When the Trash could not take it, asks about for good.
   */
  deleteDawg(dawgId: string, options?: { forGood?: boolean }): Promise<boolean>;
  /** Keeps a dawg the Trash could not take, rather than deleting it for good. */
  keepDawg(): void;
  /** Changes a field in About. Nothing is sent until `saveDawg`. */
  editDawg(dawgId: string, change: Partial<DawgFields>): void;
  /** Gives or takes back a grant in About (a folder, a site, an MCP server), sent with Save. */
  editDawgGrant(dawgId: string, change: GrantChange): void;
  /** Asks the person for a folder to grant, read only at first. */
  chooseDawgFolder(dawgId: string): Promise<void>;
  putBackDawg(dawgId: string): void;
  /** Sends the fields changed here, and only those. A refusal stays with the field. */
  saveDawg(dawgId: string): Promise<void>;
  openDawgChat(dawgId: string, chat: DawgChatChoice): void;
  /** Reads the list of a dawg's chats, for the menu that shows them. */
  listDawgChats(dawgId: string): Promise<void>;
  /** Reads the roster again after it could not be read. */
  readDawgs(): Promise<void>;
  /**
   * Milestone 9: chooses a folder someone exported and shows the dawg it holds on a card
   * (`dawg.importPreview`). Nothing is made.
   */
  importDawg(): Promise<void>;
  /** Makes the dawg on the import card as the person left it (`dawg.create`), and opens it. */
  makeImportedDawg(answer: DawgProposalAnswer): Promise<void>;
  cancelImport(): void;
  /** Writes a dawg to a folder the person chooses (`dawg.export`): the folder written, or null. */
  exportDawg(dawgId: string): Promise<string | null>;
  /**
   * Answers a dawg's proposal in a chat. The engine's refusal of a yes, at its field, or null once
   * the answer is in; the card stays open while it is refused.
   */
  answerDawgProposal(
    sessionId: SessionId,
    requestId: string,
    response: PermissionResponse,
  ): Promise<Refusal | null>;
}

/** What changes a dawg's record or grants: a read asked for before its answer may not have it. */
const CHANGES_DETAILS: ReadonlySet<MethodName> = new Set<MethodName>([
  "dawg.update",
  "dawg.setInstructions",
  "dawg.setPicture",
  "dawg.grant",
  "dawg.revoke",
  // Milestone 17: making a copy grants its repository for reading.
  "dawg.clone.make",
]);

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
  options?: { timeoutMs?: number },
) => Promise<MethodResult<M>>;

/**
 * A delete waits for the Trash: main has a minute to answer, then the engine looks for a while.
 * Past that, the window looks for itself before it says anything.
 */
export const DELETE_TIMEOUT_MS = 2 * 60_000;

export interface DawgRuntimeDeps {
  get(): AppStore;
  set(partial: Partial<AppStore>): void;
  request: Request;
  /** True while requests can be sent. */
  connected(): boolean;
  /** Puts an opened chat in the store and replays it, as any session. */
  adopt(snapshot: SessionSnapshot): Promise<void>;
  notice(text: string, tone: Notice["tone"]): void;
  sentence(error: unknown): string;
  /** The system's folder picker; null when the person cancelled. */
  chooseFolder(title: string): Promise<string | null>;
  /** Milestone 17: main opens a dawg's home in Finder, by its id. */
  revealHome(dawgId: string): Promise<void>;
  /** Milestone 13 (review): whether the person can see the window now. Default: they can. */
  looking?(): boolean;
  /** Milestone 13 (review): a dawg is gone, from any window or process. */
  forgotten?(dawgId: string): void;
  /**
   * Milestone 13 (second look): attaches a run's report to a chat's next message, sent as an
   * attached part: someone else's words, never the person's.
   */
  attachQuote?(sessionId: SessionId, quote: AttachedQuote): void;
}

export interface DawgRuntime {
  actions: DawgActions;
  /** The connection is up: reads the roster and watches it. */
  synced(): Promise<void>;
  heard(event: RosterEvent): void;
  /** Asks for what the place the tab is in needs. Called after every change of it. */
  follow(): void;
  /** Shows a chat the engine opened by itself (`/clear`, a rewind, a fork). */
  showChat(dawgId: string, chatId: SessionId): void;
  /** Sessions that are gone: a chat that shows says so rather than opening another. */
  chatsGone(ids: readonly SessionId[]): void;
  /** Milestone 13 (review): the window came forward: what shows is looked at, the settings read. */
  cameForward(): void;
  dispose(): void;
}

export function createDawgRuntime(deps: DawgRuntimeDeps): DawgRuntime {
  const { get, set, sentence } = deps;
  /** Events that came while the list they follow was on its way. Null once it is in. */
  let early: RosterEvent[] | null = [];
  /** Chats being opened, so nothing is asked for twice. */
  const opening = new Set<string>();
  /**
   * Dawgs being read. `again`: something moved since that read was asked for, so once it is in it
   * is asked for once more. `stale`: a change made here landed meanwhile, so what that read says may
   * be from before it: it is not shown, and the next one has it.
   */
  const reading = new Map<string, { again: boolean; stale: boolean }>();
  const request: Request = async (method, params, options) => {
    const answer = await deps.request(method, params, options);
    if (CHANGES_DETAILS.has(method)) {
      const under = reading.get((params as unknown as { dawgId: string }).dawgId);
      if (under !== undefined) under.stale = true;
    }
    return answer;
  };
  const picturing = new Set<string>();
  /** Pictures that could not be read since the engine was last reached. */
  const unread = new Set<string>();
  /** Dawgs this window is deleting: their going away is no news. */
  const deleting = new Set<string>();
  /** Milestone 13 (review): the report a new chat a dawg is opening goes on from. */
  const drafts = new Map<string, AttachedQuote>();

  const change = (next: (state: DawgsState) => DawgsState) => {
    const before = get().dawgs;
    const after = next(before);
    if (after !== before) set({ dawgs: after });
  };
  const go = (place: DawgPlace, layout: Partial<Layout> = {}) => {
    const { layout: now } = get();
    set({ layout: { ...now, ...layout, dawgs: { ...now.dawgs, place } } });
  };
  /** Goes there on the Dawgs side, bringing it forward. */
  const show = (place: DawgPlace) => {
    const { ui, dawgs } = get();
    const open = ui.openSubagent;
    // A subagent's transcript closes with the chat it belongs to, as it does with a session; a
    // member's work with its group chat (milestone 8).
    const ours =
      open !== null &&
      (open.sessionId in dawgs.chatOwners || groupOfSession(dawgs.groups, open.sessionId) !== null);
    if (open !== null && ours) {
      const stays =
        (place.kind === "dawg" && place.chatId === open.sessionId) ||
        (place.kind === "group" && place.sessionId === open.sessionId);
      if (!stays) set({ ui: { ...ui, openSubagent: null } });
    }
    go(place, { view: "dawgs", back: "dawgs" });
  };
  // Milestone 5: the Memory view (dawg-memory.ts).
  const memory = createMemoryRuntime({
    get: () => get().dawgs.memory,
    set: (next) => change((state) => ({ ...state, memory: next })),
    request,
    sentence,
    shown: () => {
      const { layout } = get();
      const { place } = layout.dawgs;
      const showing = layout.view === "dawgs" && place.kind === "dawg" && place.page === "memory";
      return showing ? place.dawgId : null;
    },
  });
  // Milestone 13: the Activity view (dawg-activity.ts).
  const activity = createActivityRuntime({
    get: () => get().dawgs.activity,
    set: (next) => change((state) => ({ ...state, activity: next })),
    runs: (dawgId) => get().dawgs.runs[dawgId],
    setRuns: (dawgId, runs) =>
      change((state) => ({ ...state, runs: { ...state.runs, [dawgId]: runs } })),
    request,
    sentence,
    homeOf: (dawgId) => {
      const { dawgs, sessions } = get();
      const chat = dawgs.mainChats[dawgId] ?? dawgs.chats[dawgId]?.[0]?.id;
      return (
        (chat === undefined ? undefined : sessions[chat]?.summary.cwd) ??
        dawgs.chats[dawgId]?.[0]?.cwd ??
        "/"
      );
    },
    shown: () => {
      const { layout, dawgs } = get();
      const { place } = layout.dawgs;
      if (layout.view !== "dawgs" || place.kind !== "dawg" || dawgs.phase !== "ready") return null;
      return place.dawgId in dawgs.dawgs ? { dawgId: place.dawgId, page: place.page } : null;
    },
    notice: (text) => deps.notice(text, "error"),
    looking: () => deps.looking?.() ?? true,
    pauseFailed: (why) => REPORT_WORDS.pauseFailed(why),
  });
  // Milestone 8: the group chats (dawg-groups.ts).
  const groups = createGroupRuntime({
    get: () => get().dawgs.groups,
    set: (next) => change((state) => ({ ...state, groups: next })),
    request,
    sentence,
    place: () => get().layout.dawgs.place,
    show,
    isOpen: (sessionId) => get().sessions[sessionId]?.open === true,
    adopt(snapshot) {
      // Whose conversation it is, for the words typed in it (window-state.ts).
      const groupId = snapshot.session.group?.id;
      if (groupId !== undefined) {
        change((state) => ({
          ...state,
          chatOwners: { ...state.chatOwners, [snapshot.session.id]: groupId },
        }));
      }
      return deps.adopt(snapshot);
    },
    notice: deps.notice,
  });
  // Milestone 15: the Jobs view (dawg-jobs.ts).
  const jobs = createJobsRuntime({
    get: () => get().dawgs.jobs,
    set: (next) => change((state) => ({ ...state, jobs: next })),
    request,
    sentence,
    shown: () => {
      const { layout, dawgs } = get();
      const { place } = layout.dawgs;
      if (layout.view !== "dawgs" || place.kind !== "dawg" || dawgs.phase !== "ready") return null;
      return place.dawgId in dawgs.dawgs ? { dawgId: place.dawgId, page: place.page } : null;
    },
    notice: (text) => deps.notice(text, "error"),
  });
  // Milestone 17: the Workspace view (dawg-workspace.ts).
  const workspace = createWorkspaceRuntime({
    get: () => get().dawgs.workspace,
    set: (next) => change((state) => ({ ...state, workspace: next })),
    request,
    sentence,
    chooseFolder: deps.chooseFolder,
    reveal: deps.revealHome,
    notice: (text) => deps.notice(text, "error"),
    chooseTitle: (dawgId) => WORDS.chooseRepository(nameOf(get().dawgs, dawgId) ?? WORDS.unnamed),
  });
  const changeForm = (next: (form: NewDawgForm) => NewDawgForm) =>
    change((state) => (state.form === null ? state : { ...state, form: next(state.form) }));
  const refusalOf = (error: unknown): Refusal => {
    const data = (error instanceof RpcError ? error.data : null) as {
      grant?: unknown;
      now?: unknown;
    } | null;
    return {
      field: error instanceof RpcError ? refusedDawgField(error.data) : null,
      message: sentence(error),
      ...(typeof data?.grant === "number" ? { grant: data.grant } : {}),
      ...(typeof data?.now === "string" ? { now: data.now } : {}),
    };
  };

  // Reading ---------------------------------------------------------------------------------------

  async function read(): Promise<void> {
    early = [];
    memory.reconnected();
    workspace.reconnected();
    groups.reconnected();
    // The engine is back: a picture it could not give, or had none of, is asked for again.
    unread.clear();
    change((state) => {
      const asked = Object.entries(state.images);
      const kept = asked.filter(([, image]) => image !== "");
      return kept.length === asked.length ? state : { ...state, images: Object.fromEntries(kept) };
    });
    const before = get().dawgs;
    const [list, settings, roles] = await Promise.allSettled([
      request("dawg.watch", {}),
      request("dawg.settings", {}),
      request("dawg.startingRoles", {}),
    ]);
    if (list.status === "rejected") {
      change((state) => ({ ...state, phase: "failed", problem: sentence(list.reason) }));
      return;
    }
    // Milestone 15: jobs read again where they show.
    jobs.reconnected();
    // Milestone 13: "Pause all", the defaults, and the runs listed again where they show.
    activity.reconnected(settings.status === "fulfilled" ? settings.value : null);
    const events = early;
    early = null;
    change((state) =>
      events.reduce(applyRosterEvent, {
        ...applyList(state, list.value),
        // Deleted chats stay said; anything else is tried again now that the engine is back.
        chatProblems: Object.fromEntries(
          Object.entries(state.chatProblems).filter(([, problem]) => problem.gone),
        ),
        ...(settings.status === "fulfilled" ? { order: settings.value.settings.order } : {}),
        ...(roles.status === "fulfilled" ? { startingRoles: roles.value.roles } : {}),
      }),
    );
    leaveGone(before);
    // Instructions that were read may have changed while nobody listened.
    for (const id of Object.keys(get().dawgs.details)) void readDetails(id);
  }

  /** With the open dawg gone, the tab goes to All dawgs, saying so unless it was deleted here. */
  function leaveGone(before: DawgsState): void {
    const { layout, dawgs } = get();
    const { place } = layout.dawgs;
    // Milestone 8: a group chat deleted elsewhere. One deleted here has already left its page.
    if (place.kind === "group" && !(place.groupId in dawgs.groups.groups)) {
      go({ kind: "all" });
      const name = before.groups.groups[place.groupId]?.name;
      const unreadable = dawgs.groups.unreadable[place.groupId];
      if (unreadable !== undefined) deps.notice(unreadable.message, "neutral");
      else if (name !== undefined) deps.notice(GROUP_WORDS.deletedElsewhere(name), "neutral");
      return;
    }
    if (place.kind !== "dawg" || place.dawgId in dawgs.dawgs) return;
    const { dawgId } = place;
    go({ kind: "all" });
    if (deleting.has(dawgId)) return;
    const unreadable = dawgs.unreadable[dawgId];
    const name = nameOf(before, dawgId);
    if (unreadable !== undefined) deps.notice(unreadable.message, "neutral");
    else if (name !== null) deps.notice(WORDS.deletedElsewhere(name), "neutral");
  }

  async function readDetails(dawgId: string): Promise<void> {
    const under = reading.get(dawgId);
    if (under !== undefined) {
      under.again = true;
      return;
    }
    const mine = { again: false, stale: false };
    reading.set(dawgId, mine);
    try {
      const answer = await request("dawg.get", { dawgId });
      if (mine.stale) return;
      const { dawg, instructions, instructionsProblem } = answer;
      change((state) => {
        if (!(dawgId in state.dawgs)) return state;
        const details = {
          instructions,
          problem: instructionsProblem,
          grants: answer.grants ?? null,
          // Milestone 13: its own limits on runs, for About.
          ...(answer.budgets === undefined ? {} : { budgets: answer.budgets }),
        };
        return {
          ...applyDawg(state, dawg),
          details: { ...state.details, [dawgId]: details },
        };
      });
    } catch (error) {
      if (mine.stale) return;
      change((state) => {
        // Gone meanwhile, or read before: nothing to say.
        if (!(dawgId in state.dawgs) || dawgId in state.details) return state;
        const details = { instructions: "", problem: sentence(error) };
        return { ...state, details: { ...state.details, [dawgId]: details } };
      });
    } finally {
      reading.delete(dawgId);
      if (mine.again || mine.stale) void readDetails(dawgId);
    }
  }

  /** The person's own MCP servers, for About's grants: listed, never started. */
  let readingServers = false;
  async function readServers(): Promise<void> {
    readingServers = true;
    try {
      const { servers } = await request("mcp.list", { projectDir: null });
      const mine = servers.filter((server) => server.scope === "user").map(({ name }) => name);
      change((state) => ({ ...state, servers: mine }));
    } catch {
      // About offers the servers already granted; the rest are listed once the engine answers.
      change((state) => ({ ...state, servers: [] }));
    } finally {
      readingServers = false;
    }
  }

  async function readPicture(dawgId: string, key: string): Promise<void> {
    picturing.add(key);
    let image: string | null;
    try {
      ({ image } = await request("dawg.picture", { dawgId }));
    } catch {
      // Not asked again until the engine is back: the drawing stands in meanwhile.
      unread.add(key);
      return;
    } finally {
      picturing.delete(key);
    }
    // With none to show, the drawing stands in; the empty text says it was asked for.
    change((state) =>
      dawgId in state.dawgs ? { ...state, images: { ...state.images, [key]: image ?? "" } } : state,
    );
  }

  // Chats -----------------------------------------------------------------------------------------

  /** The chat asked for; for a new one, one that nobody has said anything in yet. */
  function savedChat(dawgId: string, chat: DawgChatChoice): SessionId | null {
    if (chat.kind === "saved") return chat.sessionId;
    const { transcripts, dawgs } = get();
    const unused = dawgs.chats[dawgId]?.find(
      ({ id, title, dawg }) =>
        dawg?.main === false && title === null && (transcripts[id]?.length ?? 0) === 0,
    );
    return unused?.id ?? null;
  }

  /** Remembers whose chat a session is, and whether it is the main one now. */
  function remember(chatId: SessionId, dawgId: string, main: boolean): void {
    change((state) => ({
      ...state,
      chatOwners: { ...state.chatOwners, [chatId]: dawgId },
      ...(main ? { mainChats: { ...state.mainChats, [dawgId]: chatId } } : {}),
    }));
  }

  async function openChat(dawgId: string, chat: DawgChatChoice): Promise<void> {
    opening.add(dawgId);
    const unsay = (state: DawgsState): DawgsState => {
      if (!(dawgId in state.chatProblems)) return state;
      const { [dawgId]: _said, ...chatProblems } = state.chatProblems;
      return { ...state, chatProblems };
    };
    change(unsay);
    try {
      let snapshot: SessionSnapshot;
      try {
        snapshot = await request("dawg.openChat", { dawgId, chat });
      } catch (error) {
        // A chat kept from an earlier launch can be gone; the main one is always there.
        const gone = error instanceof RpcError && error.code === ErrorCodes.SessionNotFound;
        if (chat.kind !== "saved" || !gone) throw error;
        snapshot = await request("dawg.openChat", { dawgId, chat: { kind: "main" } });
      }
      remember(snapshot.session.id, dawgId, snapshot.session.dawg?.main === true);
      const adopted = deps.adopt(snapshot);
      // Milestone 13 (review): a new chat opened to go on from a run's report.
      const draft = drafts.get(dawgId);
      if (draft !== undefined && chat.kind === "new") {
        drafts.delete(dawgId);
        void adopted.then(() => deps.attachQuote?.(snapshot.session.id, draft));
      }
      const { place } = get().layout.dawgs;
      if (place.kind === "dawg" && place.dawgId === dawgId) {
        go({ ...place, chatId: snapshot.session.id });
      }
      await adopted;
    } catch (error) {
      change((state) => ({
        ...state,
        chatProblems: {
          ...state.chatProblems,
          [dawgId]: { gone: false, message: sentence(error) },
        },
      }));
    } finally {
      opening.delete(dawgId);
      follow();
    }
  }

  function follow(): void {
    const { layout, dawgs, sessions, onboarding } = get();
    if (dawgs.phase !== "ready" || !deps.connected() || onboarding !== null) return;
    // Milestone 17: the Workspace view is read each time it comes to show.
    const at = layout.dawgs.place;
    workspace.follow(
      layout.view === "dawgs" &&
        at.kind === "dawg" &&
        at.page === "workspace" &&
        at.dawgId in dawgs.dawgs
        ? at.dawgId
        : null,
    );
    if (layout.view !== "dawgs") return;
    for (const { id, picture } of Object.values(dawgs.dawgs)) {
      if (picture.kind !== "image") continue;
      const key = imageKey(id, picture.id);
      if (!(key in dawgs.images) && !picturing.has(key) && !unread.has(key)) {
        void readPicture(id, key);
      }
    }
    const { place } = layout.dawgs;
    // Milestone 8: a group chat's page opens its conversation.
    if (place.kind === "group") {
      groups.follow();
      return;
    }
    if (place.kind !== "dawg" || !(place.dawgId in dawgs.dawgs)) return;
    const { dawgId, page, chatId } = place;
    // Milestone 13: its runs, for the count on Activity, and the run that shows there.
    activity.follow();
    if (page === "activity") {
      // Review: its own limits, which the run's figures are measured against.
      if (!(dawgId in dawgs.details)) void readDetails(dawgId);
      return;
    }
    // Milestone 15: its jobs.
    if (page === "jobs") {
      jobs.follow();
      return;
    }
    if (page === "memory") {
      memory.follow(dawgId);
      return;
    }
    if (page === "workspace") return;
    if (page === "about") {
      if (!(dawgId in dawgs.details)) void readDetails(dawgId);
      if (dawgs.servers === null && !readingServers) void readServers();
      return;
    }
    if (opening.has(dawgId) || deleting.has(dawgId) || dawgId in dawgs.chatProblems) return;
    const session = chatId === null ? undefined : sessions[chatId];
    if (session?.open) return;
    const main = chatId === null || dawgs.mainChats[dawgId] === chatId;
    void openChat(dawgId, main ? { kind: "main" } : savedChoice(chatId));
  }

  // The actions -----------------------------------------------------------------------------------

  /** A change of one field made with one click: a failure is a notice. */
  async function update(params: MethodParams<"dawg.update">): Promise<void> {
    const name = nameOf(get().dawgs, params.dawgId) ?? WORDS.unnamed;
    try {
      const { dawg } = await request("dawg.update", params);
      change((state) => applyDawg(state, dawg));
    } catch (error) {
      deps.notice(`${WORDS.notChanged(name)}: ${sentence(error)}`, "error");
    }
  }

  async function startFrom(from: DawgFrom | null): Promise<void> {
    const { startingRoles } = get().dawgs;
    if (from === null) {
      changeForm((form) => ({ ...form, from: null }));
      return;
    }
    if (from.kind === "startingRole") {
      const role = startingRoles.find(({ id }) => id === from.id);
      if (role !== undefined) {
        changeForm((form) => withStartingRole(get().dawgs, form, role));
      }
      return;
    }
    try {
      const { dawg, instructions } = await request("dawg.get", { dawgId: from.dawgId });
      changeForm((form) => withCopy(get().dawgs, form, dawg, instructions));
    } catch (error) {
      changeForm((form) => ({ ...form, refusal: refusalOf(error) }));
    }
  }

  const actions: DawgActions = {
    ...memory.actions,
    ...activity.actions,
    ...jobs.actions,
    openRun(dawgId, runId) {
      activity.actions.openRun(dawgId, runId);
      actions.openDawg(dawgId, "activity");
    },
    openJobRun(dawgId, run) {
      change((state) =>
        state.runs[dawgId]?.[run.runId] !== undefined
          ? state
          : {
              ...state,
              runs: { ...state.runs, [dawgId]: { ...state.runs[dawgId], [run.runId]: run } },
            },
      );
      actions.openRun(dawgId, run.runId);
    },
    async grantFromReport(dawgId, grant) {
      try {
        await request("dawg.grant", { dawgId, grant });
      } catch (error) {
        return sentence(error);
      }
      // Its grants as they are now: read whole, so About and the card agree.
      void readDetails(dawgId);
      return null;
    },
    continueRunInChat(dawgId, runId) {
      const run = get().dawgs.runs[dawgId]?.[runId];
      if (run === undefined) return;
      const at = run.startedAt ?? run.sentAt;
      // Second look: the report, its title included, is attached, never typed: the person's
      // words are only what they type under it.
      const draft: AttachedQuote = {
        label: REPORT_WORDS.quoteLabel(dayOf(at, Date.now()), timeOf(at)),
        text: REPORT_WORDS.quoteText(
          dayOf(at, Date.now()),
          timeOf(at),
          titleOf(run),
          run.report?.answer == null ? null : cutAnswer(visibleText(run.report.answer)),
        ),
      };
      const unused = savedChat(dawgId, { kind: "new" });
      if (unused !== null && get().sessions[unused]?.open === true) {
        actions.openDawgChat(dawgId, { kind: "saved", sessionId: unused });
        deps.attachQuote?.(unused, draft);
        return;
      }
      drafts.set(dawgId, draft);
      // Opened before the Chat view shows, so the view does not open the main chat meanwhile.
      const opened = openChat(dawgId, { kind: "new" });
      show({ kind: "dawg", dawgId, page: "chat", chatId: null });
      void opened;
    },
    readDawgDetails(dawgId) {
      if (dawgId in get().dawgs.dawgs) void readDetails(dawgId);
    },
    async setDawgBudgets(dawgId, budgets) {
      try {
        await request("dawg.update", { dawgId, budgets });
      } catch (error) {
        return sentence(error);
      }
      // Its own limits as they are now: what was given, less what went back to the default.
      change((state) => {
        const details = state.details[dawgId];
        if (details === undefined) return state;
        const own: Record<string, number> = { ...details.budgets };
        for (const [key, value] of Object.entries(budgets)) {
          if (value === null) delete own[key];
          else if (value !== undefined) own[key] = value;
        }
        return { ...state, details: { ...state.details, [dawgId]: { ...details, budgets: own } } };
      });
      return null;
    },
    ...groups.actions,
    ...workspace.actions,
    openDawg(dawgId, asked) {
      const { layout, dawgs } = get();
      if (!(dawgId in dawgs.dawgs)) return;
      const { place } = layout.dawgs;
      const there = place.kind === "dawg" && place.dawgId === dawgId;
      // Milestone 8: a dawg that waits on the person in a group chat is answered there, from its
      // row, its card or the palette. A view asked for by name is the dawg's own.
      const asking = groupAsking(dawgs.groups, dawgId);
      if (asked === undefined && !there && asking !== null) {
        actions.openGroup(asking);
        return;
      }
      const page = asked ?? "chat";
      // Asked for again after it could not be opened: try again.
      if (page === "chat" && dawgId in dawgs.chatProblems) {
        const { [dawgId]: _said, ...chatProblems } = dawgs.chatProblems;
        set({ dawgs: { ...dawgs, chatProblems } });
      }
      // The main chat at once when it was opened before; `follow` opens it otherwise.
      const chatId = there ? place.chatId : (dawgs.mainChats[dawgId] ?? null);
      show({ kind: "dawg", dawgId, page, chatId });
    },
    showAllDawgs: () => show({ kind: "all" }),

    async newDawg(from) {
      change((state) => {
        const form = state.form;
        const keep = from === undefined && form !== null && isFormTouched(form);
        return keep ? state : { ...state, form: emptyForm(state) };
      });
      show({ kind: "new" });
      if (from !== undefined) await startFrom(from);
    },
    changeNewDawg(fields) {
      changeForm((form) => {
        const { refusal } = form;
        const answered = refusal !== null && (refusal.field === null || refusal.field in fields);
        return { ...form, ...fields, refusal: answered ? null : refusal };
      });
    },
    startNewDawgFrom: startFrom,
    cancelNewDawg() {
      change((state) => ({ ...state, form: null }));
      go({ kind: "all" });
    },
    async makeDawg() {
      const { form } = get().dawgs;
      if (form === null || form.busy) return;
      const { picture, handle } = form;
      changeForm((now) => ({ ...now, busy: true, refusal: null }));
      let made: MethodResult<"dawg.create">["dawg"];
      try {
        const answer = await request("dawg.create", {
          ...createFields(form),
          ...(picture.kind === "drawing" ? { picture } : {}),
          ...(handle === null || handle.trim() === "" ? {} : { handle }),
        });
        made = answer.dawg;
      } catch (error) {
        changeForm((now) => ({ ...now, busy: false, refusal: refusalOf(error) }));
        return;
      }
      if (picture.kind === "chosen") {
        try {
          const params = { dawgId: made.id, image: picture.image };
          made = (await request("dawg.setPicture", params)).dawg;
        } catch (error) {
          deps.notice(WORDS.pictureAfter(made.name, sentence(error)), "error");
        }
      }
      change((state) => ({ ...applyDawg(state, made), form: null }));
      const { place } = get().layout.dawgs;
      // The person may have gone elsewhere while it was made.
      if (place.kind === "new") {
        go({ kind: "dawg", dawgId: made.id, page: "chat", chatId: null });
      }
    },

    searchDawgs(search) {
      const { layout } = get();
      set({ layout: { ...layout, dawgs: { ...layout.dawgs, search } } });
    },
    async moveDawg(dawgId, place) {
      const before = get().dawgs.order;
      // Ids of dawgs that are gone stay where they were: one put back from the Trash comes back there.
      const order = keptOrder(before, movedTo(rosterOrder(get().dawgs), dawgId, place));
      change((state) => ({ ...state, order }));
      try {
        await request("dawg.setSettings", { order });
      } catch (error) {
        change((state) => (state.order === order ? { ...state, order: before } : state));
        deps.notice(`${WORDS.notMoved}: ${sentence(error)}`, "error");
      }
    },
    setDawgMode: (dawgId, mode) => update({ dawgId, mode }),
    setDawgPaused: (dawgId, paused) => update({ dawgId, paused }),
    async deleteDawg(dawgId, options = {}) {
      const before = get().dawgs;
      const name = nameOf(before, dawgId) ?? WORDS.unnamed;
      const forGood = options.forGood === true;
      deleting.add(dawgId);
      change((state) => (state.forGood === dawgId ? { ...state, forGood: null } : state));
      const gone = () => {
        const event = { dawgId, seq: Number.POSITIVE_INFINITY, time: 0 };
        change((state) => applyRosterEvent(state, { event: "dawg.removed", payload: event }));
        leaveGone(before);
        deleting.delete(dawgId);
        return true;
      };
      try {
        const params = forGood ? { dawgId, forGood } : { dawgId };
        await request("dawg.delete", params, { timeoutMs: DELETE_TIMEOUT_MS });
        return gone();
      } catch (error) {
        if (error instanceof RpcError && dawgNotTrashed(error.data) && !forGood) {
          deleting.delete(dawgId);
          // The question says what happened; nothing else need.
          change((state) =>
            dawgId in state.dawgs || dawgId in state.unreadable
              ? { ...state, forGood: dawgId }
              : state,
          );
          return false;
        }
        // No answer: it may have gone all the same. Look before saying either way.
        if (error instanceof RpcError && UNANSWERED.has(error.code)) {
          const looked = await request("dawg.get", { dawgId }).then(
            () => "here" as const,
            (again: unknown) =>
              again instanceof RpcError && again.code === ErrorCodes.InvalidParams
                ? ("gone" as const)
                : ("unknown" as const),
          );
          if (looked === "gone") return gone();
          deleting.delete(dawgId);
          const said = looked === "here" ? WORDS.deleteUnanswered(name) : WORDS.deleteUnknown(name);
          deps.notice(said, "error");
          return false;
        }
        deleting.delete(dawgId);
        // The engine's refusals say that nothing was deleted, and why; anything else is said after
        // what failed.
        const refused =
          error instanceof RpcError &&
          (error.code === ErrorCodes.InvalidState || error.code === ErrorCodes.InvalidParams);
        deps.notice(
          refused ? sentence(error) : `${WORDS.notDeleted(name)}: ${sentence(error)}`,
          "error",
        );
        return false;
      }
    },
    keepDawg() {
      change((state) => (state.forGood === null ? state : { ...state, forGood: null }));
    },

    editDawg(dawgId, fields) {
      change((state) =>
        dawgId in state.dawgs
          ? {
              ...state,
              edits: { ...state.edits, [dawgId]: withEdit(state.edits[dawgId], fields) },
            }
          : state,
      );
    },
    editDawgGrant(dawgId, grant) {
      change((state) =>
        dawgId in state.dawgs
          ? {
              ...state,
              edits: { ...state.edits, [dawgId]: withGrantEdit(state.edits[dawgId], grant) },
            }
          : state,
      );
    },
    async chooseDawgFolder(dawgId) {
      const name = nameOf(get().dawgs, dawgId) ?? WORDS.unnamed;
      const folder = await deps.chooseFolder(WORDS.chooseFolder(name)).catch(() => null);
      if (folder !== null)
        actions.editDawgGrant(dawgId, { section: "folders", path: folder, access: "read" });
    },
    putBackDawg(dawgId) {
      change((state) => {
        const { [dawgId]: _edits, ...edits } = state.edits;
        return { ...state, edits };
      });
    },
    async saveDawg(dawgId) {
      const sent = changedFields(get().dawgs, dawgId);
      const changeEdits = (next: (state: DawgsState) => Partial<DawgsState["edits"][string]>) =>
        change((state) => {
          const edits = state.edits[dawgId];
          if (edits === undefined) return state;
          return { ...state, edits: { ...state.edits, [dawgId]: { ...edits, ...next(state) } } };
        });
      if (get().dawgs.edits[dawgId]?.saving) return;
      changeEdits(() => ({ saving: true, refusal: null }));
      const { instructions, picture, ...record } = sent;
      try {
        if (instructions !== undefined) {
          const { dawg } = await request("dawg.setInstructions", { dawgId, instructions });
          change((state) => ({
            ...applyDawg(state, dawg),
            details: {
              ...state.details,
              [dawgId]: { ...state.details[dawgId], instructions, problem: null },
            },
          }));
        }
        if (picture?.kind === "chosen") {
          const { dawg } = await request("dawg.setPicture", { dawgId, image: picture.image });
          change((state) => applyDawg(state, dawg));
        }
        const drawing = picture?.kind === "drawing" ? { picture } : {};
        if (Object.keys({ ...record, ...drawing }).length > 0) {
          const { dawg } = await request("dawg.update", { dawgId, ...record, ...drawing });
          change((state) => applyDawg(state, dawg));
        }
      } catch (error) {
        changeEdits(() => ({ saving: false, refusal: refusalOf(error) }));
        return;
      }
      // What was typed while it was being saved is still to be saved.
      const left = Object.entries(get().dawgs.edits[dawgId]?.fields ?? {}).filter(
        ([field, value]) => !(field in sent) || sent[field as keyof DawgFields] !== value,
      );
      changeEdits(() => ({ fields: Object.fromEntries(left) }));
      // Grants given or taken back here, one at a time. Each stands alone: a refusal stays at its
      // section, and the others are still sent.
      let grantRefusal: { section: GrantStep["section"]; message: string } | null = null;
      for (const step of changedGrants(get().dawgs, dawgId)) {
        try {
          const params = { dawgId, grant: step.grant };
          const { grants } = await request(
            step.op === "grant" ? "dawg.grant" : "dawg.revoke",
            params,
          );
          change((state) => {
            const details = state.details[dawgId];
            if (details === undefined) return state;
            const edits = state.edits[dawgId];
            const left =
              edits?.grants === undefined
                ? {}
                : { [dawgId]: { ...edits, grants: withoutGrantStep(edits.grants, step) } };
            return {
              ...state,
              details: { ...state.details, [dawgId]: { ...details, grants } },
              edits: { ...state.edits, ...left },
            };
          });
        } catch (error) {
          grantRefusal ??= { section: step.section, message: sentence(error) };
        }
      }
      changeEdits(() => ({ saving: false, grantRefusal }));
      if (grantRefusal !== null) return;
      const unsaved =
        Object.keys(changedFields(get().dawgs, dawgId)).length > 0 ||
        changedGrants(get().dawgs, dawgId).length > 0;
      if (!unsaved) actions.putBackDawg(dawgId);
    },

    openDawgChat(dawgId, chat) {
      const { place } = get().layout.dawgs;
      if (place.kind !== "dawg" || place.dawgId !== dawgId) actions.openDawg(dawgId);
      else if (place.page !== "chat") go({ ...place, page: "chat" });
      const mainChat = get().dawgs.mainChats[dawgId] ?? null;
      const known = chat.kind === "main" ? mainChat : savedChat(dawgId, chat);
      if (known !== null && get().sessions[known]?.open === true) showChat(dawgId, known);
      else if (!opening.has(dawgId)) {
        const choice = chat.kind === "main" || known === null ? chat : savedChoice(known);
        void openChat(dawgId, choice);
      }
    },
    async listDawgChats(dawgId) {
      try {
        const { chats } = await request("dawg.chats", { dawgId });
        change((state) =>
          dawgId in state.dawgs ? { ...state, chats: { ...state.chats, [dawgId]: chats } } : state,
        );
      } catch {
        // The menu still offers the main chat and a new one.
      }
    },
    readDawgs: read,

    async importDawg() {
      let folder: string | null;
      try {
        folder = await deps.chooseFolder(WORDS.importTitle);
      } catch (error) {
        deps.notice(WORDS.importNoPicker(sentence(error)), "error");
        return;
      }
      if (folder === null) return;
      const at = folder;
      const reading = { folder: at, proposal: null, problem: null, busy: true, refusal: null };
      change((state) => ({ ...state, importing: reading }));
      show({ kind: "import" });
      let importing: ImportingDawg;
      try {
        const { proposal } = await request("dawg.importPreview", { folder: at });
        importing = { ...reading, proposal, busy: false };
      } catch (error) {
        importing = { ...reading, problem: sentence(error), busy: false };
      }
      change((state) => (state.importing?.folder === at ? { ...state, importing } : state));
    },
    async makeImportedDawg(answer) {
      const importing = get().dawgs.importing;
      if (importing === null || importing.busy) return;
      const busy = (now: ImportingDawg | null, more: Partial<ImportingDawg>) =>
        now === null ? null : { ...now, ...more };
      change((state) => ({ ...state, importing: busy(state.importing, { busy: true }) }));
      let made: MethodResult<"dawg.create">["dawg"];
      try {
        const picture = DawgPictureInputSchema.safeParse(answer.picture);
        made = (
          await request("dawg.create", {
            name: answer.name,
            handle: answer.handle,
            role: answer.role,
            description: answer.description,
            instructions: answer.instructions,
            tools: answer.tools,
            skills: answer.skills,
            ...(picture.success ? { picture: picture.data } : {}),
          })
        ).dawg;
      } catch (error) {
        const refusal = refusalOf(error);
        change((state) => ({
          ...state,
          importing: busy(state.importing, { busy: false, refusal }),
        }));
        return;
      }
      change((state) => ({ ...applyDawg(state, made), importing: null }));
      if (get().layout.dawgs.place.kind === "import") {
        go({ kind: "dawg", dawgId: made.id, page: "chat", chatId: null });
      }
    },
    cancelImport() {
      change((state) => ({ ...state, importing: null }));
      go({ kind: "all" });
    },
    async exportDawg(dawgId) {
      const dawg = get().dawgs.dawgs[dawgId];
      if (dawg === undefined) return null;
      let folder: string | null;
      try {
        folder = await deps.chooseFolder(WORDS.exportTitle(dawg.name));
        if (folder === null) return null;
        const written = (await request("dawg.export", { dawgId, folder })).folder;
        deps.notice(WORDS.exported(dawg.name, written), "neutral");
        return written;
      } catch (error) {
        deps.notice(WORDS.exportFailed(dawg.name, sentence(error)), "error");
        return null;
      }
    },
    async answerDawgProposal(sessionId, requestId, response) {
      try {
        await request("permission.respond", { sessionId, requestId, response });
        return null;
      } catch (error) {
        return refusalOf(error);
      }
    },
  };

  function showChat(dawgId: string, chatId: SessionId): void {
    change((state) => {
      const { [dawgId]: _said, ...chatProblems } = state.chatProblems;
      return { ...state, chatProblems };
    });
    remember(chatId, dawgId, get().sessions[chatId]?.summary.dawg?.main === true);
    show({ kind: "dawg", dawgId, page: "chat", chatId });
  }

  return {
    actions,
    synced: read,
    heard(event) {
      if (early !== null) {
        early.push(event);
        return;
      }
      const before = get().dawgs;
      change((state) => applyRosterEvent(state, event));
      if (get().dawgs === before) return;
      if (event.event === "dawg.memoryChanged") {
        memory.heard(event);
        return;
      }
      // Milestone 15: its jobs changed, or one of its runs did (dawg-jobs.ts).
      jobs.heard(event);
      if (event.event === "dawg.jobsChanged") return;
      // Milestone 13: a run moved on, or its dawg did.
      activity.heard(event);
      // Review: a dawg gone is muted no longer.
      if (event.event === "dawg.removed") deps.forgotten?.(event.payload.dawgId);
      leaveGone(before);
      if (!("dawgId" in event.payload)) return;
      const { dawgId } = event.payload;
      if (dawgId in get().dawgs.details) void readDetails(dawgId);
    },
    follow,
    showChat,
    cameForward() {
      follow();
      void activity.readSettings();
    },
    dispose: () => activity.dispose(),
    chatsGone(ids) {
      const { layout, dawgs } = get();
      const { place } = layout.dawgs;
      if (place.kind !== "dawg" || place.chatId === null || !ids.includes(place.chatId)) return;
      const { dawgId } = place;
      go({ ...place, chatId: null });
      set({
        dawgs: {
          ...dawgs,
          chatProblems: { ...dawgs.chatProblems, [dawgId]: { gone: true, message: null } },
        },
      });
    },
  };
}

const savedChoice = (sessionId: SessionId): DawgChatChoice => ({ kind: "saved", sessionId });

/** Milestone 13 (review): a report's answer as a new chat's message quotes it, at most this long. */
const QUOTED_CHARACTERS = 1500;

function cutAnswer(answer: string): string {
  if (answer.length <= QUOTED_CHARACTERS) return answer;
  const segments = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(answer)];
  let kept = "";
  for (const { segment } of segments) {
    if (kept.length + segment.length > QUOTED_CHARACTERS) break;
    kept += segment;
  }
  return `${kept}…`;
}

/** Errors that say only that no answer came. */
const UNANSWERED: ReadonlySet<number> = new Set([
  ErrorCodes.RequestTimeout,
  ErrorCodes.ConnectionClosed,
]);
