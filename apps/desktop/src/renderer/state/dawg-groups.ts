/**
 * The Dawgs tab's group chats (Phase 6, milestone 8): the roster's group chats from `dawg.watch`
 * and their events, the form for a new one, and the requests that make, change, open, continue and
 * delete one. The engine runs the rounds; the window shows them and never decides who speaks.
 *
 * - A group chat is opened when its page shows, as a dawg's chat is with its Chat view
 *   (`dawg.group.open`, a session snapshot); from then on it is a session like any other.
 * - Its record changes with one click each in the page's menu; a refusal is a notice, in the
 *   engine's words. The form for a new one keeps its refusal under the field it is about.
 * - Events carry what a group chat is now, whole, with their own `seq`, as the dawgs' do.
 */
import {
  DAWG_GROUP_LIMITS,
  type DawgGroup,
  type DawgGroupAnswers,
  type DawgGroupListResult,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type RosterEvent,
  RpcError,
  type SessionId,
  type SessionSnapshot,
  type UnreadableDawgGroup,
} from "@dawg/protocol";
import { GROUP_WORDS } from "../dawgs/group-words.ts";
import type { DawgPlace } from "./dawgs.ts";

// ---------------------------------------------------------------------------------------------
// The state
// ---------------------------------------------------------------------------------------------

/** The form for a new group chat. The first member picked is the lead. */
export interface NewGroupForm {
  name: string;
  /** The dawgs picked, by id, in the order picked: the lead first. */
  members: readonly string[];
  answers: DawgGroupAnswers;
  /** Rounds after one message before it pauses. */
  rounds: number;
  busy: boolean;
  /** What the engine refused, under the field it names ("name", "members"), or for the form. */
  refusal: { field: "name" | "members" | null; message: string } | null;
}

export interface GroupsState {
  groups: Readonly<Record<string, DawgGroup>>;
  unreadable: Readonly<Record<string, UnreadableDawgGroup>>;
  /** Every id, in the order they were made; those that cannot be read last. */
  made: readonly string[];
  seqs: Readonly<Record<string, number>>;
  form: NewGroupForm | null;
  /** Why a group chat's conversation could not be opened, in the engine's words. */
  problems: Readonly<Record<string, string>>;
}

export const NO_GROUPS: GroupsState = {
  groups: {},
  unreadable: {},
  made: [],
  seqs: {},
  form: null,
  problems: {},
};

function without<T>(record: Readonly<Record<string, T>>, id: string): Readonly<Record<string, T>> {
  if (!(id in record)) return record;
  const { [id]: _gone, ...rest } = record;
  return rest;
}

function forget(state: GroupsState, id: string): GroupsState {
  return {
    ...state,
    groups: without(state.groups, id),
    unreadable: without(state.unreadable, id),
    made: state.made.filter((other) => other !== id),
    seqs: without(state.seqs, id),
    problems: without(state.problems, id),
  };
}

/** The group chats of `dawg.watch`'s answer, whole. Absent from an engine without them: none. */
export function applyGroupList(
  state: GroupsState,
  list: DawgGroupListResult | undefined,
  lastSeqs: Readonly<Record<string, number>> | undefined,
): GroupsState {
  const groups = Object.fromEntries((list?.groups ?? []).map((group) => [group.id, group]));
  const unreadable = Object.fromEntries((list?.unreadable ?? []).map((one) => [one.id, one]));
  const gone = state.made.filter((id) => !(id in groups) && !(id in unreadable));
  return {
    ...gone.reduce(forget, state),
    groups,
    unreadable,
    made: [...Object.keys(groups), ...Object.keys(unreadable)],
    seqs: { ...lastSeqs },
  };
}

/** What a group chat is now, from an event or the answer to a change made here. */
export function applyGroup(state: GroupsState, group: DawgGroup): GroupsState {
  if (state.groups[group.id] === group) return state;
  return {
    ...state,
    groups: { ...state.groups, [group.id]: group },
    unreadable: without(state.unreadable, group.id),
    made: state.made.includes(group.id) ? state.made : [...state.made, group.id],
  };
}

type GroupEvent = Extract<RosterEvent, { event: "dawg.group.updated" | "dawg.group.removed" }>;

export function isGroupEvent(event: RosterEvent): event is GroupEvent {
  return event.event === "dawg.group.updated" || event.event === "dawg.group.removed";
}

/** One of the group chats' events; the same state when it is older than what is known. */
export function applyGroupEvent(state: GroupsState, event: GroupEvent): GroupsState {
  const { groupId, seq } = event.payload;
  if (seq <= (state.seqs[groupId] ?? 0)) return state;
  if (event.event === "dawg.group.removed") return forget(state, groupId);
  const seen = { ...state, seqs: { ...state.seqs, [groupId]: seq } };
  const { group, unreadable } = event.payload;
  if (group !== null) return applyGroup(seen, group);
  if (unreadable === null) return state;
  return {
    ...seen,
    groups: without(seen.groups, groupId),
    unreadable: { ...seen.unreadable, [groupId]: unreadable },
    made: seen.made.includes(groupId) ? seen.made : [...seen.made, groupId],
  };
}

/** A group chat is gone (deleted here): everything kept for it goes. */
export function withoutGroup(state: GroupsState, groupId: string): GroupsState {
  return forget(state, groupId);
}

/**
 * Group chats that wait for the person: a member asks, or handed the decision to them. One whose
 * ask is a dawg's that is counted already (`counted`) is that one need, not a second.
 */
export function groupsNeedingPerson(
  state: Pick<GroupsState, "groups">,
  counted: ReadonlySet<string> = new Set(),
): number {
  return Object.values(state.groups).filter(
    (group) =>
      group.state === "needs-you" && (group.asking == null || !counted.has(group.asking.id)),
  ).length;
}

/**
 * The group chat that waits on the person's answer to a dawg's ask, if one does (`asking`, from an
 * engine that says): that dawg's row opens it, not the dawg's own chat.
 */
export function groupAsking(state: GroupsState, dawgId: string): string | null {
  for (const id of state.made) {
    const group = state.groups[id];
    if (group?.state === "needs-you" && group.asking?.id === dawgId) return id;
  }
  return null;
}

/** The group chat whose conversation a session is, if it is one this window knows. */
export function groupOfSession(state: GroupsState, sessionId: SessionId): DawgGroup | null {
  for (const group of Object.values(state.groups)) {
    if (group.sessionId === sessionId) return group;
  }
  return null;
}

/** An empty form: no name, nobody picked, the lead answers, the engine's rounds. */
export function emptyGroupForm(): NewGroupForm {
  return {
    name: "",
    members: [],
    answers: "lead",
    rounds: DAWG_GROUP_LIMITS.rounds,
    busy: false,
    refusal: null,
  };
}

/** The form with a dawg picked or put back. Six at most; the first picked leads. */
export function withMemberPicked(form: NewGroupForm, dawgId: string): NewGroupForm {
  const picked = form.members.includes(dawgId);
  if (!picked && form.members.length >= DAWG_GROUP_LIMITS.members) return form;
  const members = picked ? form.members.filter((id) => id !== dawgId) : [...form.members, dawgId];
  const refusal = form.refusal?.field === "members" ? null : form.refusal;
  return { ...form, members, refusal };
}

/** The form with a picked dawg made the lead: first in the list. */
export function withLead(form: NewGroupForm, dawgId: string): NewGroupForm {
  if (!form.members.includes(dawgId)) return form;
  return { ...form, members: [dawgId, ...form.members.filter((id) => id !== dawgId)] };
}

/** Rounds kept within what the engine takes. */
export function clampRounds(rounds: number): number {
  return Math.max(1, Math.min(DAWG_GROUP_LIMITS.maxRounds, Math.round(rounds)));
}

/** Whether the form can be sent: a name, and at least two dawgs. */
export function canStartGroup(form: NewGroupForm): boolean {
  return form.name.trim() !== "" && form.members.length >= DAWG_GROUP_LIMITS.minMembers;
}

/** The members of a group chat as a list changed by one step from its menu. */
export type GroupChange =
  | { kind: "add"; dawgId: string }
  | { kind: "remove"; dawgId: string }
  | { kind: "lead"; dawgId: string }
  | { kind: "answers"; answers: DawgGroupAnswers }
  | { kind: "rounds"; rounds: number };

/** What `dawg.group.update` is sent for one change, against the group chat as it is now. */
export function updateParams(
  group: DawgGroup,
  change: GroupChange,
): MethodParams<"dawg.group.update"> {
  const groupId = group.id;
  switch (change.kind) {
    case "add":
      return { groupId, members: [...group.members, change.dawgId] };
    case "remove":
      return { groupId, members: group.members.filter((id) => id !== change.dawgId) };
    case "lead":
      return { groupId, lead: change.dawgId };
    case "answers":
      return { groupId, answers: change.answers };
    case "rounds":
      return { groupId, limits: { rounds: clampRounds(change.rounds) } };
  }
}

// ---------------------------------------------------------------------------------------------
// The runtime
// ---------------------------------------------------------------------------------------------

export interface GroupActions {
  /** Shows a group chat's page (the Dawgs side comes forward). Its conversation is opened there. */
  openGroup(groupId: string): void;
  /** Shows the form for a new group chat, with what was typed earlier still there. */
  newGroup(): void;
  changeNewGroup(change: Partial<Pick<NewGroupForm, "name" | "answers" | "rounds">>): void;
  /** Picks a dawg for the new group chat, or puts it back. */
  pickGroupMember(dawgId: string): void;
  /** Makes a picked dawg the new group chat's lead. */
  leadNewGroup(dawgId: string): void;
  cancelNewGroup(): void;
  /** Makes the group chat (`dawg.group.create`) and opens it. A refusal stays in the form. */
  makeGroup(): Promise<void>;
  /** One change from the page's menu (`dawg.group.update`). A refusal is a notice. */
  changeGroup(groupId: string, change: GroupChange): Promise<void>;
  /** Deletes a group chat and its conversation, once the person has confirmed. False on failure. */
  deleteGroup(groupId: string): Promise<boolean>;
  /** Goes on from where the rounds paused at a limit (`dawg.group.continue`). Only the person. */
  continueGroup(groupId: string): Promise<void>;
}

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

export interface GroupRuntimeDeps {
  get(): GroupsState;
  set(next: GroupsState): void;
  request: Request;
  /** The place on the Dawgs side, and moving there (bringing the side forward). */
  place(): DawgPlace;
  show(place: DawgPlace): void;
  /** Whether a session is open on the connection, with its events. */
  isOpen(sessionId: SessionId): boolean;
  /** Puts an opened conversation in the store and replays it, as any session. */
  adopt(snapshot: SessionSnapshot): Promise<void>;
  notice(text: string, tone: "neutral" | "error"): void;
  sentence(error: unknown): string;
}

export interface GroupRuntime {
  actions: GroupActions;
  /** Asks for what a group chat's page needs: its conversation, opened. */
  follow(): void;
  /** The engine is back: a conversation that could not be opened is tried again. */
  reconnected(): void;
}

/** The field a refusal of `dawg.group.create` names, if it is one of the form's. */
function refusedField(error: unknown): "name" | "members" | null {
  const data = error instanceof RpcError ? (error.data as { field?: unknown } | null) : null;
  const field = data?.field;
  return field === "name" || field === "members" ? field : null;
}

export function createGroupRuntime(deps: GroupRuntimeDeps): GroupRuntime {
  const { get, set, request, sentence } = deps;
  /** Group chats being opened, so none is asked for twice. */
  const opening = new Set<string>();
  const change = (next: (state: GroupsState) => GroupsState) => {
    const before = get();
    const after = next(before);
    if (after !== before) set(after);
  };
  const changeForm = (next: (form: NewGroupForm) => NewGroupForm) =>
    change((state) => (state.form === null ? state : { ...state, form: next(state.form) }));
  const nameOf = (groupId: string) =>
    get().groups[groupId]?.name ?? get().unreadable[groupId]?.name ?? GROUP_WORDS.unnamed;

  async function open(groupId: string): Promise<void> {
    opening.add(groupId);
    change((state) => ({ ...state, problems: without(state.problems, groupId) }));
    try {
      const snapshot = await request("dawg.group.open", { groupId });
      const adopted = deps.adopt(snapshot);
      const place = deps.place();
      if (place.kind === "group" && place.groupId === groupId) {
        deps.show({ kind: "group", groupId, sessionId: snapshot.session.id });
      }
      await adopted;
    } catch (error) {
      change((state) =>
        groupId in state.groups
          ? { ...state, problems: { ...state.problems, [groupId]: sentence(error) } }
          : state,
      );
    } finally {
      opening.delete(groupId);
    }
  }

  function follow(): void {
    const place = deps.place();
    if (place.kind !== "group") return;
    const { groupId, sessionId } = place;
    const state = get();
    const group = state.groups[groupId];
    if (group === undefined || opening.has(groupId) || groupId in state.problems) return;
    if (sessionId !== null && sessionId === group.sessionId && deps.isOpen(sessionId)) return;
    void open(groupId);
  }

  const actions: GroupActions = {
    openGroup(groupId) {
      const state = get();
      if (!(groupId in state.groups)) return;
      // Asked for again after it could not be opened: try again.
      if (groupId in state.problems) {
        change((now) => ({ ...now, problems: without(now.problems, groupId) }));
      }
      const { sessionId } = state.groups[groupId] as DawgGroup;
      deps.show({ kind: "group", groupId, sessionId: deps.isOpen(sessionId) ? sessionId : null });
    },
    newGroup() {
      change((state) => {
        const form = state.form;
        const touched = form !== null && (form.name.trim() !== "" || form.members.length > 0);
        return touched ? state : { ...state, form: emptyGroupForm() };
      });
      deps.show({ kind: "newGroup" });
    },
    changeNewGroup(fields) {
      changeForm((form) => {
        const refusal = form.refusal;
        const answered = refusal !== null && (refusal.field === null || refusal.field in fields);
        const rounds = fields.rounds === undefined ? form.rounds : clampRounds(fields.rounds);
        return { ...form, ...fields, rounds, refusal: answered ? null : refusal };
      });
    },
    pickGroupMember: (dawgId) => changeForm((form) => withMemberPicked(form, dawgId)),
    leadNewGroup: (dawgId) => changeForm((form) => withLead(form, dawgId)),
    cancelNewGroup() {
      change((state) => ({ ...state, form: null }));
      deps.show({ kind: "all" });
    },
    async makeGroup() {
      const form = get().form;
      if (form === null || form.busy || !canStartGroup(form)) return;
      changeForm((now) => ({ ...now, busy: true, refusal: null }));
      let made: DawgGroup;
      try {
        const [lead] = form.members;
        ({ group: made } = await request("dawg.group.create", {
          name: form.name.trim(),
          members: [...form.members],
          ...(lead === undefined ? {} : { lead }),
          answers: form.answers,
          limits: { rounds: clampRounds(form.rounds) },
        }));
      } catch (error) {
        const refusal = { field: refusedField(error), message: sentence(error) };
        changeForm((now) => ({ ...now, busy: false, refusal }));
        return;
      }
      change((state) => ({ ...applyGroup(state, made), form: null }));
      // The person may have gone elsewhere while it was made.
      if (deps.place().kind === "newGroup") {
        deps.show({ kind: "group", groupId: made.id, sessionId: null });
      }
    },
    async changeGroup(groupId, step) {
      const group = get().groups[groupId];
      if (group === undefined) return;
      try {
        const { group: changed } = await request("dawg.group.update", updateParams(group, step));
        change((state) => applyGroup(state, changed));
      } catch (error) {
        deps.notice(`${GROUP_WORDS.notChanged(group.name)}: ${sentence(error)}`, "error");
      }
    },
    async deleteGroup(groupId) {
      const name = nameOf(groupId);
      try {
        await request("dawg.group.delete", { groupId });
      } catch (error) {
        deps.notice(`${GROUP_WORDS.notDeleted(name)}: ${sentence(error)}`, "error");
        return false;
      }
      change((state) => withoutGroup(state, groupId));
      const place = deps.place();
      if (place.kind === "group" && place.groupId === groupId) deps.show({ kind: "all" });
      return true;
    },
    async continueGroup(groupId) {
      const group = get().groups[groupId];
      if (group === undefined) return;
      try {
        await request("dawg.group.continue", { groupId });
      } catch (error) {
        deps.notice(`${GROUP_WORDS.notContinued(group.name)}: ${sentence(error)}`, "error");
      }
    },
  };

  return {
    actions,
    follow,
    reconnected() {
      change((state) =>
        Object.keys(state.problems).length === 0 ? state : { ...state, problems: {} },
      );
    },
  };
}
