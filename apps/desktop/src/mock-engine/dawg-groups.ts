/**
 * Group chats in the mock engine (Phase 6, milestone 7), for the tab's group chat page (milestone
 * 8). A group chat is one of the mock's sessions with its group in its settings; the rounds after
 * the person's message are played by the protocol's own rules of who speaks
 * (`dawg-group-rounds.ts`), with scripted lines:
 *
 * - a message that names nobody goes to the lead, who names the next member; that member answers,
 *   and the lead closes;
 * - a message that names members goes to them; "pass" in it makes the others pass;
 * - "decide" in it makes the lead hand the decision to the person (`@you`);
 * - a paused member is passed over; the limits pause the rounds, and Continue goes on.
 *
 * Each member's turn is a `subagent.updated` with `agent.member`, and a member that spoke adds a
 * message with `message.started.dawg`, as the engine sends them. No member session is played:
 * "Show work" replays an empty one. No Node APIs (the mock runs in a browser tab too).
 */
import {
  afterTurn,
  continued,
  DAWG_GROUP_LIMITS,
  type Dawg,
  type DawgGroup,
  type DawgGroupEnd,
  type DawgGroupListResult,
  ErrorCodes,
  inOrder,
  isPass,
  namedIn,
  nextStep,
  type ParsedParams,
  type RosterEvent,
  type RoundsGroup,
  type RoundsState,
  RpcError,
  type SubagentInfo,
  startRounds,
} from "@dawg/protocol";
import type { MockDawgs } from "./dawgs.ts";
import { IDLE, WORKING } from "./generate.ts";
import { type Step, scaledDelay } from "./player.ts";
import type { MockSession, SessionSettings } from "./session.ts";

type Watcher = (event: RosterEvent) => void;

export interface MockGroupHost {
  dawgs: MockDawgs;
  homeDir: string;
  now(): number;
  speed(): number;
  make(settings: SessionSettings): MockSession;
  remove(session: MockSession): void;
  play(session: MockSession, steps: Step[]): void;
  /** A session by its id, while it is there. */
  session(id: string): MockSession | undefined;
}

interface MockGroup {
  group: DawgGroup;
  sessionId: string;
  /** Where the rounds paused, for Continue. */
  paused: RoundsState | null;
  /** How many member turns were told so far, for their ids. */
  agents: number;
}

function invalid(message: string, field?: string): RpcError {
  return new RpcError(ErrorCodes.InvalidParams, message, field === undefined ? {} : { field });
}

export class MockGroups {
  readonly #host: MockGroupHost;
  readonly #groups = new Map<string, MockGroup>();
  readonly #watchers = new Map<object, Watcher>();
  readonly #seqs = new Map<string, number>();
  #made = 0;

  constructor(host: MockGroupHost) {
    this.#host = host;
  }

  // The roster -----------------------------------------------------------------------------------

  list(): DawgGroupListResult {
    return {
      groups: [...this.#groups.values()].map(({ group }) => ({ ...group })),
      unreadable: [],
    };
  }

  watch(connection: object, watcher: Watcher) {
    this.#watchers.set(connection, watcher);
    const groupLastSeqs = Object.fromEntries(
      [...this.#seqs].filter(([id]) => this.#groups.has(id)),
    );
    return { groups: this.list(), groupLastSeqs };
  }

  unwatch(connection: object): void {
    this.#watchers.delete(connection);
  }

  #tell(groupId: string): void {
    if (this.#watchers.size === 0) return;
    const seq = (this.#seqs.get(groupId) ?? 0) + 1;
    this.#seqs.set(groupId, seq);
    const found = this.#groups.get(groupId);
    const base = { groupId, seq, time: this.#host.now() };
    const told: RosterEvent =
      found === undefined
        ? { event: "dawg.group.removed", payload: base }
        : {
            event: "dawg.group.updated",
            payload: { ...base, group: { ...found.group }, unreadable: null },
          };
    for (const watcher of [...this.#watchers.values()]) watcher(told);
  }

  // The person's acts ------------------------------------------------------------------------------

  create(params: ParsedParams<"dawg.group.create">): { group: DawgGroup } {
    if (this.#groups.size >= DAWG_GROUP_LIMITS.groups) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `There are ${DAWG_GROUP_LIMITS.groups} group chats, the most dawg-code keeps. Delete one first.`,
      );
    }
    const name = this.#name(params.name);
    const members = this.#members(params.members);
    const lead = params.lead ?? members[0] ?? null;
    if (lead !== null && !members.includes(lead)) {
      throw invalid("The lead must be one of the members.", "lead");
    }
    this.#made += 1;
    const id = `g-${String(this.#made).padStart(8, "0")}`;
    const folder = `${this.#host.homeDir}/.dawg/dawgs/groups/${id}`;
    const session = this.#host.make({
      title: name,
      cwd: folder,
      projectDir: folder,
      mode: "default",
      model: null,
      effort: null,
      archived: false,
      additionalDirectories: [],
      group: { id, pause: null },
    });
    const now = this.#host.now();
    const group: DawgGroup = {
      id,
      name,
      members,
      lead,
      answers: params.answers ?? "lead",
      limits: {
        rounds: params.limits?.rounds ?? DAWG_GROUP_LIMITS.rounds,
        turns: params.limits?.turns ?? DAWG_GROUP_LIMITS.turns,
      },
      sessionId: session.id,
      state: "resting",
      stateDetail: null,
      pause: null,
      readOnly: false,
      createdAt: now,
      updatedAt: now,
    };
    this.#groups.set(group.id, { group, sessionId: session.id, paused: null, agents: 0 });
    this.#tell(group.id);
    return { group: { ...group } };
  }

  update(params: ParsedParams<"dawg.group.update">): { group: DawgGroup } {
    const found = this.#find(params.groupId);
    const session = this.#host.session(found.sessionId);
    const members =
      params.members === undefined ? found.group.members : this.#members(params.members);
    if (
      session?.busy === true &&
      (params.members !== undefined ||
        (params.lead !== undefined && params.lead !== found.group.lead))
    ) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${found.group.name} is talking now. Press Stop first, then change its members or its lead.`,
      );
    }
    const lead =
      params.lead ??
      (members.includes(found.group.lead ?? "") ? found.group.lead : (members[0] ?? null));
    if (lead !== null && !members.includes(lead)) {
      throw invalid("The lead must be one of the members.", "lead");
    }
    found.group = {
      ...found.group,
      ...(params.name === undefined ? {} : { name: this.#name(params.name) }),
      ...(params.answers === undefined ? {} : { answers: params.answers }),
      members,
      lead,
      limits: { ...found.group.limits, ...params.limits },
      readOnly: members.length < DAWG_GROUP_LIMITS.minMembers,
      updatedAt: this.#host.now(),
    };
    if (params.name !== undefined && session !== undefined) {
      session.updateSettings({ title: found.group.name }, ["title"]);
    }
    this.#tell(found.group.id);
    return { group: { ...found.group } };
  }

  delete({ groupId }: ParsedParams<"dawg.group.delete">): Record<string, never> {
    const found = this.#find(groupId);
    const session = this.#host.session(found.sessionId);
    if (session !== undefined) this.#host.remove(session);
    this.#groups.delete(groupId);
    this.#tell(groupId);
    return {};
  }

  /** The group chat's session, to open on the connection. */
  open({ groupId }: ParsedParams<"dawg.group.open">): MockSession {
    const found = this.#find(groupId);
    const session = this.#host.session(found.sessionId);
    if (session === undefined) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `The conversation of ${found.group.name} cannot be found.`,
      );
    }
    return session;
  }

  /** Whether a session is a group chat's. */
  owns(session: MockSession): boolean {
    return session.settings.group !== undefined;
  }

  /** The person's message: the rounds after it, scripted. */
  prompt(session: MockSession, text: string): { turnId: string } {
    const found = this.#bySession(session);
    if (found.group.readOnly) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${found.group.name} has fewer than ${DAWG_GROUP_LIMITS.minMembers} members, so it can be read but not written to. Add a member to talk in it again.`,
      );
    }
    found.paused = null;
    const turnId = session.ids.fresh("turn");
    session.emit("session.status", { ...WORKING, message: null });
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text }], mentions: [] },
      command: null,
    });
    this.#play(session, found, turnId, startRounds(text, this.#roundsGroup(found)), text);
    return { turnId };
  }

  continue({ groupId }: ParsedParams<"dawg.group.continue">): { turnId: string } {
    const found = this.#find(groupId);
    const session = this.#host.session(found.sessionId);
    if (session === undefined || found.paused === null) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${found.group.name} is not paused at a limit, so there is nothing to continue.`,
      );
    }
    if (session.busy) throw new RpcError(ErrorCodes.SessionBusy, "A turn is already running.");
    const from = continued(found.paused);
    found.paused = null;
    const turnId = session.ids.fresh("turn");
    session.emit("session.status", { ...WORKING, message: null });
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text: "Continue" }], mentions: [] },
      command: null,
      group: { id: found.group.id, name: found.group.name, continued: true },
    });
    this.#play(session, found, turnId, from, "");
    return { turnId };
  }

  // The rounds -------------------------------------------------------------------------------------

  #roundsGroup(found: MockGroup): RoundsGroup {
    const { dawgs } = this.#host.dawgs.list();
    const handles = new Map(dawgs.map((dawg) => [dawg.id, dawg.handle]));
    const members = found.group.members.filter((id) => handles.has(id));
    return { members, lead: found.group.lead, answers: found.group.answers, handles };
  }

  /** Plays the rounds out by the protocol's rules, each member's line scripted. */
  #play(
    session: MockSession,
    found: MockGroup,
    turnId: string,
    from: RoundsState,
    message: string,
  ): void {
    const group = this.#roundsGroup(found);
    const { dawgs } = this.#host.dawgs.list();
    const byId = new Map(dawgs.map((dawg) => [dawg.id, dawg]));
    const speed = this.#host.speed();
    const steps: Step[] = [];
    let state = from;
    let end: DawgGroupEnd = { ended: "done", pause: null };
    let leadAsked = false;
    for (let guard = 0; guard < 100; guard += 1) {
      const next = nextStep(state, group, found.group.limits);
      state = next.state;
      const step = next.step;
      if (step.kind === "done") break;
      if (step.kind === "pause") {
        end = { ended: "limit", pause: step.pause };
        found.paused = state;
        break;
      }
      const dawg = byId.get(step.id);
      if (dawg === undefined) continue;
      found.agents += 1;
      const agentId = `member-${found.agents}`;
      const said = dawg.paused ? null : this.#line(dawg, group, step, message, leadAsked);
      if (step.id === group.lead && !step.closing) leadAsked = true;
      steps.push(
        ...this.#turnSteps(session, turnId, agentId, dawg, step, said, speed, found.group.name),
      );
      const after = afterTurn(state, group, step.id, said === "pass" ? null : said, !dawg.paused);
      state = after.state;
      if (after.you) {
        end = { ended: "you", pause: null };
        break;
      }
    }
    steps.push({
      delay: scaledDelay(200, speed),
      run: () => {
        session.emit("turn.finished", {
          turnId,
          stopReason: "completed",
          finalText: null,
          error: null,
          durationMs: 1000,
          group: end,
        });
        session.emit("session.status", IDLE);
        const pause = end.pause;
        session.settings = { ...session.settings, group: { id: found.group.id, pause } };
        found.group = {
          ...found.group,
          state: pause !== null ? "paused" : end.ended === "you" ? "needs-you" : "resting",
          stateDetail:
            pause !== null
              ? `Paused after ${pause.count} ${pause.limit === "rounds" ? "rounds" : "member turns"}`
              : null,
          pause,
        };
        this.#tell(found.group.id);
      },
    });
    found.group = { ...found.group, state: "working", stateDetail: null, pause: null };
    session.settings = { ...session.settings, group: { id: found.group.id, pause: null } };
    this.#tell(found.group.id);
    this.#host.play(session, steps);
  }

  /** What a member says, scripted; "pass", or null for a paused one passed over. */
  #line(
    dawg: Dawg,
    group: RoundsGroup,
    step: { closing: boolean; round: number },
    message: string,
    leadAsked: boolean,
  ): string {
    const lead = dawg.id === group.lead;
    if (step.closing) return "Bringing it together: we looked at it, and it is ready.";
    if (lead && /decide/i.test(message)) return "@you, this one is yours to decide.";
    const named = namedIn(message);
    if (lead && !leadAsked && named.handles.size === 0 && !named.all) {
      const next = inOrder(group.members, group).find((id) => id !== dawg.id);
      const handle = next === undefined ? null : group.handles.get(next);
      if (handle != null) return `@${handle}, could you look at this?`;
    }
    if (!lead && /\bpass\b/i.test(message)) return "pass";
    return `${dawg.name} here: I looked at it, and it is right.`;
  }

  #turnSteps(
    session: MockSession,
    turnId: string,
    agentId: string,
    dawg: Dawg,
    step: { round: number; closing: boolean },
    said: string | null,
    speed: number,
    groupName: string,
  ): Step[] {
    const label = { id: dawg.id, name: dawg.name, handle: dawg.handle };
    const now = () => this.#host.now();
    const passed = dawg.paused
      ? ("paused" as const)
      : said !== null && isPass(said)
        ? ("pass" as const)
        : null;
    const base = (): SubagentInfo => ({
      agentId,
      sessionId: `${session.id}-${dawg.handle}`,
      agentType: "dawg",
      description: `${dawg.name} in ${groupName}`,
      toolCallId: null,
      turnId,
      fork: false,
      background: false,
      status: "running",
      queuePosition: null,
      worktree: null,
      startedAt: now(),
      endedAt: null,
      toolUses: 0,
      activity: null,
      result: null,
      error: null,
      member: { ...label, round: step.round, closing: step.closing, passed: null },
    });
    if (dawg.paused) {
      return [
        {
          delay: scaledDelay(100, speed),
          run: () =>
            session.emit("subagent.updated", {
              agent: {
                ...base(),
                status: "completed",
                endedAt: now(),
                member: { ...label, round: step.round, closing: step.closing, passed },
              },
            }),
        },
      ];
    }
    return [
      {
        delay: scaledDelay(300, speed),
        run: () => {
          session.emit("session.status", { ...WORKING, message: `${dawg.name} is speaking` });
          session.emit("subagent.updated", { agent: { ...base(), activity: "Reading the notes" } });
        },
      },
      {
        delay: scaledDelay(700, speed),
        run: () => {
          const ended = {
            ...base(),
            status: "completed" as const,
            endedAt: now(),
            toolUses: 1,
            result: said,
            member: { ...label, round: step.round, closing: step.closing, passed },
          };
          session.emit("subagent.updated", { agent: ended });
          if (passed !== null || said === null) return;
          const messageId = session.ids.fresh("message");
          session.emit("message.started", {
            turnId,
            messageId,
            dawg: { ...label, agentId, sessionId: ended.sessionId },
          });
          session.emit("message.finished", {
            turnId,
            messageId,
            text: said,
            reasoning: null,
            toolCalls: [],
          });
        },
      },
    ];
  }

  // Internals ----------------------------------------------------------------------------------------

  #find(groupId: string): MockGroup {
    const found = this.#groups.get(groupId);
    if (found === undefined) throw invalid(`There is no group chat with the id ${groupId}.`);
    return found;
  }

  #bySession(session: MockSession): MockGroup {
    const id = session.settings.group?.id;
    const found = id === undefined ? undefined : this.#groups.get(id);
    if (found === undefined) throw new RpcError(ErrorCodes.SessionNotFound, "No such group chat.");
    return found;
  }

  #name(text: string): string {
    const name = text.trim();
    if (name === "") throw invalid("Give the group chat a name.", "name");
    if ([...name].length > DAWG_GROUP_LIMITS.nameCharacters) {
      throw invalid(
        `The name is longer than ${DAWG_GROUP_LIMITS.nameCharacters} characters.`,
        "name",
      );
    }
    return name;
  }

  #members(ids: readonly string[]): string[] {
    const known = new Set(this.#host.dawgs.list().dawgs.map((dawg) => dawg.id));
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) throw invalid("A member is in the list twice.", "members");
      seen.add(id);
      if (!known.has(id)) throw invalid(`There is no dawg with the id ${id}.`, "members");
    }
    if (ids.length < DAWG_GROUP_LIMITS.minMembers) {
      throw invalid(
        `A group chat needs at least ${DAWG_GROUP_LIMITS.minMembers} dawgs.`,
        "members",
      );
    }
    if (ids.length > DAWG_GROUP_LIMITS.members) {
      throw invalid(`A group chat has at most ${DAWG_GROUP_LIMITS.members} dawgs.`, "members");
    }
    return [...ids];
  }
}
