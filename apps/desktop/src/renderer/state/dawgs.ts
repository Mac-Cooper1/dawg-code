/**
 * The Dawgs tab's part of the state (Phase 6, milestone 4), and what changes it, without the engine
 * or the store: the roster from `dawg.watch` and its events, the person's order, the form for a new
 * dawg, and what the person changed in a dawg's About and has not saved.
 *
 * - Events carry what a dawg is now, whole, so applying one twice does no harm. Each dawg's `seq`
 *   says which are older than the list (protocol, "The roster's events").
 * - What the person typed is kept apart from what the engine knows. A dawg changed elsewhere
 *   meanwhile shows its new text in every field not changed here, and saving sends only the others.
 */
import {
  DAWG_ORDER_MAX,
  DAWG_RUN_LIMITS,
  type Dawg,
  type DawgDrawing,
  type DawgField,
  type DawgFrom,
  type DawgGrant,
  type DawgGrants,
  type DawgList,
  type DawgPicture,
  type DawgProposal,
  type DawgRunBudgets,
  type DawgRunInfo,
  type DawgStartingRole,
  dawgHandleFromName,
  freeDawgColor,
  type MethodResult,
  type RosterEvent,
  type SessionId,
  type SessionSummary,
  type SubagentColor,
  type UnreadableDawg,
} from "@dawg/protocol";
import { HEAD_NAMES, headName } from "../dawgs/heads.ts";
import { TOOL_GROUPS, withGroup } from "../dawgs/tools.ts";
import type { ActivityState } from "./dawg-activity.ts";
import {
  applyGroupEvent,
  applyGroupList,
  type GroupsState,
  groupsNeedingPerson,
  isGroupEvent,
  NO_GROUPS,
} from "./dawg-groups.ts";
import { type JobsState, NO_JOBS } from "./dawg-jobs.ts";
import { type MemoryState, NO_MEMORY, withoutDawg } from "./dawg-memory.ts";
import { NO_WORKSPACES, type WorkspaceState, withoutWorkspace } from "./dawg-workspace.ts";
import type { Layout } from "./types.ts";

// ---------------------------------------------------------------------------------------------
// Where the tab is
// ---------------------------------------------------------------------------------------------

export const DAWG_PAGES = ["chat", "activity", "jobs", "workspace", "memory", "about"] as const;
/** The views of a dawg's page. Milestone 13: Activity; milestone 15: Jobs; milestone 17: Workspace. */
export type DawgPage = (typeof DAWG_PAGES)[number];

export type DawgPlace =
  | { kind: "all" }
  | { kind: "new" }
  /** Milestone 9: a dawg read from a folder, on its card (`DawgsState.importing`). */
  | { kind: "import" }
  /** Milestone 8: the form for a new group chat (`GroupsState.form`). */
  | { kind: "newGroup" }
  /**
   * Milestone 8: a group chat's page, and its conversation once it is open here. Null while it is
   * being opened, as a dawg's chat is.
   */
  | { kind: "group"; groupId: string; sessionId: SessionId | null }
  | {
      kind: "dawg";
      dawgId: string;
      page: DawgPage;
      /** The chat that shows. Null: the main one, which is being opened or not yet asked for. */
      chatId: SessionId | null;
    };

export interface DawgsLayout {
  place: DawgPlace;
  /** Filters the roster by name or role. Not kept between launches. */
  search: string;
}

export const ALL_DAWGS: DawgsLayout = { place: { kind: "all" }, search: "" };

/** The side of the window Settings covers, or the one that shows. */
export function sideShown(layout: Pick<Layout, "view" | "back">): "sessions" | "dawgs" {
  return layout.view === "settings" ? layout.back : layout.view;
}

/**
 * The chat on screen on the Dawgs side: the open dawg's, while its Chat view shows, or the group
 * chat's conversation (milestone 8).
 */
export function shownChat(layout: Pick<Layout, "dawgs">): SessionId | null {
  const { place } = layout.dawgs;
  if (place.kind === "group") return place.sessionId;
  return place.kind === "dawg" && place.page === "chat" ? place.chatId : null;
}

/**
 * The session the window works on, whichever side shows: the selected coding session, or the chat.
 * The panes, the title bar's buttons, the palette and the menus follow it.
 */
export function shownSession(
  layout: Pick<Layout, "view" | "back" | "dawgs" | "selectedSessionId">,
): SessionId | null {
  return sideShown(layout) === "dawgs" ? shownChat(layout) : layout.selectedSessionId;
}

/** A coding session, which the sessions side lists. A dawg's chat is listed under its dawg only. */
export function isCoding(summary: Pick<SessionSummary, "dawg">): boolean {
  return summary.dawg === undefined;
}

// ---------------------------------------------------------------------------------------------
// A dawg as a form holds it
// ---------------------------------------------------------------------------------------------

/** A picture in a form: a drawing, the image the dawg has, or one chosen now and not sent yet. */
export type FormPicture =
  | { kind: "drawing"; drawing: DawgDrawing; color: SubagentColor }
  | { kind: "image"; id?: string | undefined }
  | { kind: "chosen"; image: string };

export interface DawgFields {
  name: string;
  role: string;
  description: string;
  picture: FormPicture;
  instructions: string;
  tools: DawgList;
  skills: DawgList;
}

/** What a copy takes from the dawg it copies, as the spec has it, and nothing else. */
export type CopiedFields = Pick<
  DawgFields,
  "role" | "description" | "instructions" | "tools" | "skills"
>;
const COPIED = ["role", "description", "instructions", "tools", "skills"] as const;

/** What the engine refused, where it is about. */
export interface Refusal {
  field: DawgField | null;
  message: string;
  /** Milestone 9: the grant of a proposal it is about, by its place in the card's list. */
  grant?: number;
  /** Milestone 9: a field of a suggested change, as it is now: it changed since the card. */
  now?: string;
}

export interface NewDawgForm extends DawgFields {
  /** The starting role picked, or the dawg it is a copy of. Null: the person's own role. */
  from: DawgFrom | null;
  /** For a copy: what the copied dawg brought, so only what the person changed is sent with it. */
  copied: CopiedFields | null;
  /** Null: made from the name, and shown as it will be. Empty: the person cleared it, and the
   * engine makes one from the name. */
  handle: string | null;
  /** The name suggested with the starting role, while it is still the suggestion. */
  suggested: string | null;
  /** More options are unfolded. */
  more: boolean;
  busy: boolean;
  refusal: Refusal | null;
}

/**
 * Milestone 9: a folder someone exported, read by the engine as a card (`dawg.importPreview`), or
 * why it could not be. Nothing is made until the person says yes on it.
 */
export interface ImportingDawg {
  folder: string;
  proposal: DawgProposal | null;
  /** Why the folder could not be read as a dawg, in the engine's words. */
  problem: string | null;
  busy: boolean;
  refusal: Refusal | null;
}

/** What the person changed in About and has not saved, with how saving went. */
export interface DawgEdits {
  fields: Partial<DawgFields>;
  saving: boolean;
  refusal: Refusal | null;
  /** Grants given or taken back here (milestone 3's, shown in About). Absent: none. */
  grants?: GrantEdits;
  /** What the engine said about a grant, at its section. */
  grantRefusal?: { section: GrantSection; message: string } | null;
}

/** A dawg's instructions and grants, which the list leaves out. */
export interface DawgDetails {
  instructions: string;
  /** Why they cannot be read, for the person. */
  problem: string | null;
  /** What it may touch beside its own folder. Null from an engine without grants. */
  grants?: DawgGrants | null;
  /** Milestone 13: its own limits on runs; the others are the Dawgs settings' defaults. */
  budgets?: DawgRunBudgets;
}

// ---------------------------------------------------------------------------------------------
// Grants in About
// ---------------------------------------------------------------------------------------------

/** About's sections of grants. */
export type GrantSection = "mcp" | "folders" | "hosts";

/**
 * Grants as the person left them in About, by what each is about: a folder's access (null: taken
 * back), whether a site or an MCP server is granted. Only what was touched here is in it, so
 * saving sends only that, whatever changed elsewhere meanwhile.
 */
export interface GrantEdits {
  folders: Readonly<Record<string, "read" | "write" | null>>;
  hosts: Readonly<Record<string, boolean>>;
  mcp: Readonly<Record<string, boolean>>;
}

export const NO_GRANT_EDITS: GrantEdits = { folders: {}, hosts: {}, mcp: {} };

/** One change of grants to send: `dawg.grant` or `dawg.revoke`. */
export interface GrantStep {
  section: GrantSection;
  op: "grant" | "revoke";
  grant: DawgGrant;
}

/** One change the person made in About. */
export type GrantChange =
  | { section: "folders"; path: string; access: "read" | "write" | null }
  | { section: "hosts"; host: string; on: boolean }
  | { section: "mcp"; server: string; on: boolean };

/** The grants as About shows them: the engine's, with what was changed here laid over them. */
export function shownGrants(base: DawgGrants, edits: GrantEdits): DawgGrants {
  const folders = base.folders.flatMap((folder) => {
    const wanted = edits.folders[folder.path];
    if (wanted === undefined) return [folder];
    return wanted === null ? [] : [{ ...folder, access: wanted }];
  });
  for (const [path, access] of Object.entries(edits.folders)) {
    if (access !== null && !base.folders.some((folder) => folder.path === path)) {
      folders.push({ path, access, broken: null });
    }
  }
  const named = (list: readonly string[], wanted: Readonly<Record<string, boolean>>) => [
    ...list.filter((name) => wanted[name] !== false),
    ...Object.entries(wanted)
      .filter(([name, on]) => on && !list.includes(name))
      .map(([name]) => name),
  ];
  return { folders, hosts: named(base.hosts, edits.hosts), mcp: named(base.mcp, edits.mcp) };
}

/** What saving sends for the grants changed here, against the engine's grants now. */
export function grantSteps(base: DawgGrants, edits: GrantEdits): GrantStep[] {
  const steps: GrantStep[] = [];
  for (const [path, wanted] of Object.entries(edits.folders)) {
    const now = base.folders.find((folder) => folder.path === path)?.access ?? null;
    if (now === wanted) continue;
    const step = (op: GrantStep["op"], write?: true): GrantStep => ({
      section: "folders",
      op,
      grant: { kind: "folder", path, ...(write ? { write } : {}) },
    });
    if (wanted === null) steps.push(step("revoke"));
    else if (wanted === "write") steps.push(step("grant", true));
    else if (now === "write") steps.push(step("revoke", true));
    else steps.push(step("grant"));
  }
  for (const [host, on] of Object.entries(edits.hosts)) {
    if (on === base.hosts.includes(host)) continue;
    steps.push({ section: "hosts", op: on ? "grant" : "revoke", grant: { kind: "host", host } });
  }
  for (const [server, on] of Object.entries(edits.mcp)) {
    if (on === base.mcp.includes(server)) continue;
    steps.push({ section: "mcp", op: on ? "grant" : "revoke", grant: { kind: "mcp", server } });
  }
  return steps;
}

/** The edits with a change of grants laid over them. A refusal at its section goes with it. */
export function withGrantEdit(edits: DawgEdits | undefined, change: GrantChange): DawgEdits {
  const before = edits ?? { fields: {}, saving: false, refusal: null };
  const grants = before.grants ?? NO_GRANT_EDITS;
  const next: GrantEdits =
    change.section === "folders"
      ? { ...grants, folders: { ...grants.folders, [change.path]: change.access } }
      : change.section === "hosts"
        ? { ...grants, hosts: { ...grants.hosts, [change.host]: change.on } }
        : { ...grants, mcp: { ...grants.mcp, [change.server]: change.on } };
  const refusal = before.grantRefusal ?? null;
  return {
    ...before,
    grants: next,
    grantRefusal: refusal !== null && refusal.section === change.section ? null : refusal,
  };
}

/**
 * The edits less a step the engine took. Dropped whatever it answered, since it may keep the grant
 * under another name (a folder by its real path, through links).
 */
export function withoutGrantStep(edits: GrantEdits, step: GrantStep): GrantEdits {
  const { grant } = step;
  const drop = <T>(record: Readonly<Record<string, T>>, key: string) => {
    const { [key]: _done, ...rest } = record;
    return rest;
  };
  if (grant.kind === "folder") return { ...edits, folders: drop(edits.folders, grant.path) };
  if (grant.kind === "host") return { ...edits, hosts: drop(edits.hosts, grant.host) };
  // Milestone 6: a handoff grant is given at once ("May hand work to"), never with Save changes.
  if (grant.kind === "dawg") return edits;
  return { ...edits, mcp: drop(edits.mcp, grant.server) };
}

/** What saving would send for a dawg's grants; none before its grants are read. */
export function changedGrants(state: DawgsState, id: string): GrantStep[] {
  const base = state.details[id]?.grants;
  const edits = state.edits[id]?.grants;
  if (base === undefined || base === null || edits === undefined) return [];
  return grantSteps(base, edits);
}

// ---------------------------------------------------------------------------------------------
// The roster
// ---------------------------------------------------------------------------------------------

export interface DawgsState {
  /** `failed` keeps whatever was known before, with `problem` saying why it may be out of date. */
  phase: "loading" | "ready" | "failed";
  problem: string | null;
  dawgs: Readonly<Record<string, Dawg>>;
  unreadable: Readonly<Record<string, UnreadableDawg>>;
  /** Every id, in the order they were made; those that cannot be read last. */
  made: readonly string[];
  /** The person's order. May name dawgs that are gone and leave out new ones. */
  order: readonly string[];
  seqs: Readonly<Record<string, number>>;
  startingRoles: readonly DawgStartingRole[];
  details: Readonly<Record<string, DawgDetails>>;
  /** Images of the person's own, in base64, by the picture's id. */
  images: Readonly<Record<string, string>>;
  /** Each dawg's chats, as last listed. */
  chats: Readonly<Record<string, readonly SessionSummary[]>>;
  /** Why a dawg's chat could not be opened, or that it was deleted while it showed. */
  chatProblems: Readonly<Record<string, { gone: boolean; message: string | null }>>;
  /** Each dawg's main chat, as last opened. `/clear` and a rewind hand it on to another session. */
  mainChats: Readonly<Record<string, SessionId>>;
  /** Whose chat a session is, for the words typed in it (window-state.ts). */
  chatOwners: Readonly<Record<SessionId, string>>;
  form: NewDawgForm | null;
  /** Milestone 9: the dawg being imported, while its card shows. */
  importing: ImportingDawg | null;
  edits: Readonly<Record<string, DawgEdits>>;
  /** A dawg the Trash could not take: the person is asked whether to delete it for good. */
  forGood: string | null;
  /** Milestone 5: what the Memory view has read of each dawg's notes, and About you. */
  memory: MemoryState;
  /** The person's own MCP servers, which a dawg may be granted. Null until read for About. */
  servers: readonly string[] | null;
  /** Milestone 8: the group chats on the roster, and the form for a new one. */
  groups: GroupsState;
  /**
   * Milestone 12: each dawg's runs the engine told of while the window watched, the latest of
   * each by its id, for the Activity view (milestone 13) to begin from.
   */
  runs: Readonly<Record<string, Readonly<Record<string, DawgRunInfo>>>>;
  /** Milestone 17: what each dawg's Workspace view has read, and the person's acts there. */
  workspace: WorkspaceState;
  /** Milestone 13: the Activity view: which runs were listed, the one shown, transcripts. */
  activity: ActivityState;
  /** Milestone 15: the Jobs view: each dawg's jobs, as last read. */
  jobs: JobsState;
}

export const NO_DAWGS: DawgsState = {
  phase: "loading",
  problem: null,
  dawgs: {},
  unreadable: {},
  made: [],
  order: [],
  seqs: {},
  startingRoles: [],
  details: {},
  images: {},
  chats: {},
  chatProblems: {},
  mainChats: {},
  chatOwners: {},
  form: null,
  importing: null,
  edits: {},
  forGood: null,
  memory: NO_MEMORY,
  servers: null,
  groups: NO_GROUPS,
  runs: {},
  workspace: NO_WORKSPACES,
  // As dawg-activity.ts's `NO_ACTIVITY`, which this module cannot import: it reads the reducer.
  activity: {
    listed: {},
    open: {},
    transcripts: {},
    pauseAll: null,
    onBattery: false,
    settingsProblem: null,
    defaults: null,
  },
  jobs: NO_JOBS,
};

function byRunId(list: readonly DawgRunInfo[]): Record<string, DawgRunInfo> {
  return Object.fromEntries(list.map((run) => [run.runId, run]));
}

function byId<T extends { id: string }>(list: readonly T[]): Record<string, T> {
  return Object.fromEntries(list.map((one) => [one.id, one]));
}

function without<T>(record: Readonly<Record<string, T>>, id: string): Readonly<Record<string, T>> {
  if (!(id in record)) return record;
  const { [id]: _gone, ...rest } = record;
  return rest;
}

/**
 * Where an image is kept in `DawgsState.images`: by its dawg and its picture, so a new picture is
 * asked for and a dawg's go with it.
 */
export function imageKey(dawgId: string, pictureId: string | undefined): string {
  return `${dawgId}/${pictureId ?? ""}`;
}

/** The images kept, less a dawg's, but for the one it shows now. */
function imagesWithout(
  images: Readonly<Record<string, string>>,
  dawgId: string,
  keep: string | null = null,
): Readonly<Record<string, string>> {
  const mine = Object.keys(images).filter((key) => key.startsWith(`${dawgId}/`) && key !== keep);
  if (mine.length === 0) return images;
  return Object.fromEntries(Object.entries(images).filter(([key]) => !mine.includes(key)));
}

/** A dawg is gone: everything kept for it goes, but its place in the order. */
function forget(state: DawgsState, id: string): DawgsState {
  const owners = Object.entries(state.chatOwners).filter(([, dawgId]) => dawgId !== id);
  return {
    ...state,
    dawgs: without(state.dawgs, id),
    unreadable: without(state.unreadable, id),
    made: state.made.filter((other) => other !== id),
    seqs: without(state.seqs, id),
    details: without(state.details, id),
    images: imagesWithout(state.images, id),
    chats: without(state.chats, id),
    chatProblems: without(state.chatProblems, id),
    mainChats: without(state.mainChats, id),
    chatOwners: Object.fromEntries(owners),
    edits: without(state.edits, id),
    forGood: state.forGood === id ? null : state.forGood,
    memory: withoutDawg(state.memory, id),
    runs: without(state.runs, id),
    workspace: withoutWorkspace(state.workspace, id),
    activity: {
      ...state.activity,
      listed: without(state.activity.listed, id),
      open: without(state.activity.open, id),
    },
    jobs: { ...state.jobs, dawgs: without(state.jobs.dawgs, id) },
  };
}

/** The answer to `dawg.watch`: the roster whole. Dawgs it does not have are gone. */
export function applyList(state: DawgsState, list: MethodResult<"dawg.watch">): DawgsState {
  const dawgs = byId(list.dawgs);
  const unreadable = byId(list.unreadable);
  const gone = state.made.filter((id) => !(id in dawgs) && !(id in unreadable));
  return {
    ...gone.reduce(forget, state),
    phase: "ready",
    problem: null,
    dawgs,
    unreadable,
    made: [...list.dawgs, ...list.unreadable].map(({ id }) => id),
    seqs: list.lastSeqs,
    // Milestone 8: the group chats, from an engine that has them.
    groups: applyGroupList(state.groups, list.groups, list.groupLastSeqs),
  };
}

/** What a dawg is now, from an event or the answer to a change made here. */
export function applyDawg(state: DawgsState, dawg: Dawg): DawgsState {
  if (state.dawgs[dawg.id] === dawg) return state;
  const { picture } = dawg;
  const shown = picture.kind === "image" ? imageKey(dawg.id, picture.id) : null;
  return {
    ...state,
    dawgs: { ...state.dawgs, [dawg.id]: dawg },
    images: imagesWithout(state.images, dawg.id, shown),
    unreadable: without(state.unreadable, dawg.id),
    made: state.made.includes(dawg.id) ? state.made : [...state.made, dawg.id],
  };
}

/** One of the roster's events; the same state when it is older than what is known. */
export function applyRosterEvent(state: DawgsState, event: RosterEvent): DawgsState {
  // Milestone 8: the group chats' own events, with their own `seq`.
  if (isGroupEvent(event)) {
    const groups = applyGroupEvent(state.groups, event);
    return groups === state.groups ? state : { ...state, groups };
  }
  const { dawgId, seq } = event.payload;
  if (seq <= (state.seqs[dawgId] ?? 0)) return state;
  if (event.event === "dawg.removed") return forget(state, dawgId);
  const seen = { ...state, seqs: { ...state.seqs, [dawgId]: seq } };
  // Milestone 5: what a dawg's notes say is read again where it shows (dawg-memory.ts).
  if (event.event === "dawg.memoryChanged") return seen;
  // Milestone 15: and so are its jobs (dawg-jobs.ts).
  if (event.event === "dawg.jobsChanged") return seen;
  // Milestone 12: a run of the dawg's, kept as it is now; the latest few hundred.
  if (event.event === "dawg.run.updated") {
    const { run } = event.payload;
    const kept = Object.values({ ...seen.runs[dawgId], [run.runId]: run })
      .sort((a, b) => b.sentAt - a.sentAt)
      .slice(0, DAWG_RUN_LIMITS.listed);
    return { ...seen, runs: { ...seen.runs, [dawgId]: byRunId(kept) } };
  }
  const { dawg, unreadable } = event.payload;
  if (dawg !== null) return applyDawg(seen, dawg);
  if (unreadable === null) return state;
  return {
    ...seen,
    dawgs: without(seen.dawgs, dawgId),
    unreadable: { ...seen.unreadable, [dawgId]: unreadable },
    made: seen.made.includes(dawgId) ? seen.made : [...seen.made, dawgId],
  };
}

/** Every id as the roster shows them: the person's order, then the others as they were made. */
export function rosterOrder(state: Pick<DawgsState, "made" | "order">): string[] {
  const known = new Set(state.made);
  const placed = state.order.filter((id) => known.has(id));
  const named = new Set(placed);
  return [...placed, ...state.made.filter((id) => !named.has(id))];
}

/**
 * The order to keep, from the roster's as it now shows: each place a dawg of the roster had takes
 * the one shown there now, and an id it does not know (one in the Trash, which may come back)
 * stays where it was. Dawgs made since come last. Over the limit, unknown ids go first.
 */
export function keptOrder(saved: readonly string[], shown: readonly string[]): string[] {
  const known = new Set(shown);
  const queue = [...shown];
  const seen = new Set<string>();
  const order: string[] = [];
  for (const id of saved) {
    if (seen.has(id)) continue;
    seen.add(id);
    const next = known.has(id) ? queue.shift() : id;
    if (next !== undefined) order.push(next);
  }
  order.push(...queue);
  let over = order.length - DAWG_ORDER_MAX;
  return order.filter((id) => {
    if (over <= 0 || known.has(id)) return true;
    over -= 1;
    return false;
  });
}

/** The order with one dawg moved to a place among them all, counted without it. */
export function movedTo(order: readonly string[], id: string, place: number): string[] {
  const others = order.filter((other) => other !== id);
  const at = Math.max(0, Math.min(others.length, place));
  return [...others.slice(0, at), id, ...others.slice(at)];
}

/**
 * Dawgs and group chats that wait for the person: what the switch counts. A dawg's ask in a group
 * chat is one need, counted once (milestone 8).
 */
export function countNeedingPerson(state: Pick<DawgsState, "dawgs" | "groups">): number {
  const needing = Object.values(state.dawgs).filter((dawg) => dawg.state === "needs-you");
  return needing.length + groupsNeedingPerson(state.groups, new Set(needing.map(({ id }) => id)));
}

export function nameOf(state: Pick<DawgsState, "dawgs" | "unreadable">, id: string): string | null {
  return state.dawgs[id]?.name ?? state.unreadable[id]?.name ?? null;
}

// ---------------------------------------------------------------------------------------------
// The form for a new dawg
// ---------------------------------------------------------------------------------------------

/** A picture as a form starts from it: a drawing this version knows, or the image as it is. */
export function formPicture(picture: DawgPicture): FormPicture {
  if (picture.kind === "image") return { kind: "image", id: picture.id };
  const { drawing, color } = picture;
  // The app's own mark is kept as it is, until the person picks another.
  return { kind: "drawing", drawing: drawing === "mark" ? "mark" : headName(drawing), color };
}

function usedColors(state: DawgsState): SubagentColor[] {
  return Object.values(state.dawgs).flatMap(({ picture }) =>
    picture.kind === "drawing" ? [picture.color] : [],
  );
}

function takenHandles(state: DawgsState): Set<string> {
  const all = [...Object.values(state.dawgs), ...Object.values(state.unreadable)];
  return new Set(all.flatMap(({ handle }) => (handle === null ? [] : [handle])));
}

/** The first of a starting role's names that no dawg has. */
export function freeName(state: DawgsState, role: DawgStartingRole): string {
  const all = [...Object.values(state.dawgs), ...Object.values(state.unreadable)];
  const taken = new Set(all.map(({ name }) => name?.toLowerCase()));
  return role.names?.find((name) => !taken.has(name.toLowerCase())) ?? "";
}

/** The handle a form shows: the person's, or the one its name gives. Empty while it has no name. */
export function formHandle(state: DawgsState, form: Pick<NewDawgForm, "name" | "handle">): string {
  if (form.handle !== null) return form.handle;
  return form.name.trim() === "" ? "" : dawgHandleFromName(form.name, takenHandles(state));
}

/** For a role of the person's own, until they choose: no commands, and no sites opened. */
const OWN_ROLE_TOOLS = TOOL_GROUPS.filter(
  ({ id }) => id === "run" || id === "open",
).reduce<DawgList>((list, group) => withGroup(group, list, false), "all");

/** An empty form: a role of the person's own, with the first drawing no dawg has. */
export function emptyForm(state: DawgsState): NewDawgForm {
  const drawn = new Set(
    Object.values(state.dawgs).flatMap(({ picture }) =>
      picture.kind === "drawing" ? [headName(picture.drawing)] : [],
    ),
  );
  const roles = new Set(state.startingRoles.map(({ picture }) => picture?.drawing));
  const drawing =
    HEAD_NAMES.find((name) => !drawn.has(name) && !roles.has(name)) ??
    HEAD_NAMES.find((name) => !drawn.has(name)) ??
    "husky";
  return {
    name: "",
    role: "",
    description: "",
    picture: { kind: "drawing", drawing, color: freeDawgColor(usedColors(state)) },
    instructions: "",
    tools: OWN_ROLE_TOOLS,
    skills: "all",
    from: null,
    copied: null,
    handle: null,
    suggested: null,
    more: false,
    busy: false,
    refusal: null,
  };
}

/**
 * The form with a starting role's words, tools and drawing in it. The role's colour is used while
 * no dawg has it. A name the person typed stays; an empty one, or the last suggestion, becomes a
 * name of this role that is free.
 */
export function withStartingRole(
  state: DawgsState,
  form: NewDawgForm,
  role: DawgStartingRole,
): NewDawgForm {
  const typed = form.name.trim() !== "" && form.name !== form.suggested;
  const suggested = typed ? null : freeName(state, role);
  return {
    ...form,
    from: { kind: "startingRole", id: role.id },
    copied: null,
    name: typed ? form.name : (suggested ?? ""),
    suggested,
    role: role.role,
    description: role.description,
    instructions: role.instructions,
    tools: role.tools,
    picture: {
      kind: "drawing",
      drawing: headName(role.picture?.drawing ?? ""),
      color: freeDawgColor(usedColors(state), role.picture?.color),
    },
    refusal: null,
  };
}

/** The form as a copy of a dawg: its role, words, lists and drawing, and a colour of its own. */
export function withCopy(
  state: DawgsState,
  form: NewDawgForm,
  dawg: Dawg,
  instructions: string,
): NewDawgForm {
  const { role, description, tools, skills, picture } = dawg;
  const drawing = picture.kind === "drawing" ? headName(picture.drawing) : null;
  return {
    ...form,
    from: { kind: "dawg", dawgId: dawg.id },
    copied: { role, description, instructions, tools, skills },
    name: form.name === form.suggested ? "" : form.name,
    suggested: null,
    role,
    description,
    instructions,
    tools,
    skills,
    picture:
      drawing === null
        ? form.picture
        : { kind: "drawing", drawing, color: freeDawgColor(usedColors(state)) },
    refusal: null,
  };
}

/** Whether the person has put anything in the form that starting again would throw away. */
export function isFormTouched(form: NewDawgForm): boolean {
  const { name, role, description, instructions, handle } = form;
  return [name, role, description, instructions, handle ?? ""].some((text) => text.trim() !== "");
}

// ---------------------------------------------------------------------------------------------
// Changing one
// ---------------------------------------------------------------------------------------------

/** A dawg's fields as the engine has them. Null while its instructions have not been read. */
export function savedFields(state: DawgsState, id: string): DawgFields | null {
  const dawg = state.dawgs[id];
  const details = state.details[id];
  if (dawg === undefined || details === undefined) return null;
  const { name, role, description, tools, skills } = dawg;
  const picture = formPicture(dawg.picture);
  return { name, role, description, picture, tools, skills, instructions: details.instructions };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What the person changed that differs from what the engine has now: what saving would send. */
export function changedFields(state: DawgsState, id: string): Partial<DawgFields> {
  const saved = savedFields(state, id);
  const edits = state.edits[id];
  if (saved === null || edits === undefined) return {};
  return Object.fromEntries(
    Object.entries(edits.fields).filter(
      ([field, value]) => !same(value, saved[field as keyof DawgFields]),
    ),
  );
}

/** The edits with a change laid over them. A refusal about a field goes once it is changed. */
export function withEdit(edits: DawgEdits | undefined, change: Partial<DawgFields>): DawgEdits {
  const before = edits ?? { fields: {}, saving: false, refusal: null };
  const { refusal } = before;
  const answered = refusal !== null && (refusal.field === null || refusal.field in change);
  return {
    ...before,
    fields: { ...before.fields, ...change },
    refusal: answered ? null : refusal,
  };
}

/**
 * What `dawg.create` is sent for the form's words and lists. A copy names the dawg it copies, so the
 * engine copies what a copy takes, and sends only what the person changed on top of it.
 */
export function createFields(form: NewDawgForm): {
  from?: DawgFrom;
  name: string;
} & Partial<CopiedFields> {
  const { name, copied, from } = form;
  const all = {
    role: form.role,
    description: form.description,
    instructions: form.instructions,
    tools: form.tools,
    skills: form.skills,
  };
  if (from?.kind !== "dawg" || copied === null) return { name, ...all };
  const changed = COPIED.filter(
    (field) => JSON.stringify(all[field]) !== JSON.stringify(copied[field]),
  );
  return { name, from, ...Object.fromEntries(changed.map((field) => [field, all[field]])) };
}
