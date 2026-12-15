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
  type Dawg,
  type DawgDrawing,
  type DawgField,
  type DawgFrom,
  type DawgList,
  type DawgPicture,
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
import type { Layout } from "./types.ts";

// ---------------------------------------------------------------------------------------------
// Where the tab is
// ---------------------------------------------------------------------------------------------

export const DAWG_PAGES = ["chat", "about"] as const;
/** The views of a dawg's page. Memory, Activity and the others come with their milestones. */
export type DawgPage = (typeof DAWG_PAGES)[number];

export type DawgPlace =
  | { kind: "all" }
  | { kind: "new" }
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

/** The chat on screen on the Dawgs side: the open dawg's, while its Chat view shows. */
export function shownChat(layout: Pick<Layout, "dawgs">): SessionId | null {
  const { place } = layout.dawgs;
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

/** What the engine refused, where it is about. */
export interface Refusal {
  field: DawgField | null;
  message: string;
}

export interface NewDawgForm extends DawgFields {
  /** The starting role picked, or the dawg it is a copy of. Null: the person's own role. */
  from: DawgFrom | null;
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

/** What the person changed in About and has not saved, with how saving went. */
export interface DawgEdits {
  fields: Partial<DawgFields>;
  saving: boolean;
  refusal: Refusal | null;
}

/** A dawg's instructions, which the list leaves out. */
export interface DawgDetails {
  instructions: string;
  /** Why they cannot be read, for the person. */
  problem: string | null;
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
  edits: Readonly<Record<string, DawgEdits>>;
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
  edits: {},
};

function byId<T extends { id: string }>(list: readonly T[]): Record<string, T> {
  return Object.fromEntries(list.map((one) => [one.id, one]));
}

function without<T>(record: Readonly<Record<string, T>>, id: string): Readonly<Record<string, T>> {
  if (!(id in record)) return record;
  const { [id]: _gone, ...rest } = record;
  return rest;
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
    chats: without(state.chats, id),
    chatProblems: without(state.chatProblems, id),
    mainChats: without(state.mainChats, id),
    chatOwners: Object.fromEntries(owners),
    edits: without(state.edits, id),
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
  };
}

/** What a dawg is now, from an event or the answer to a change made here. */
export function applyDawg(state: DawgsState, dawg: Dawg): DawgsState {
  if (state.dawgs[dawg.id] === dawg) return state;
  return {
    ...state,
    dawgs: { ...state.dawgs, [dawg.id]: dawg },
    unreadable: without(state.unreadable, dawg.id),
    made: state.made.includes(dawg.id) ? state.made : [...state.made, dawg.id],
  };
}

/** One of the roster's events; the same state when it is older than what is known. */
export function applyRosterEvent(state: DawgsState, event: RosterEvent): DawgsState {
  const { dawgId, seq } = event.payload;
  if (seq <= (state.seqs[dawgId] ?? 0)) return state;
  if (event.event === "dawg.removed") return forget(state, dawgId);
  const seen = { ...state, seqs: { ...state.seqs, [dawgId]: seq } };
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

/** The order with one dawg moved to a place among them all, counted without it. */
export function movedTo(order: readonly string[], id: string, place: number): string[] {
  const others = order.filter((other) => other !== id);
  const at = Math.max(0, Math.min(others.length, place));
  return [...others.slice(0, at), id, ...others.slice(at)];
}

/** Dawgs that wait for the person: what the switch counts. */
export function countNeedingPerson(state: Pick<DawgsState, "dawgs">): number {
  return Object.values(state.dawgs).filter((dawg) => dawg.state === "needs-you").length;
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
