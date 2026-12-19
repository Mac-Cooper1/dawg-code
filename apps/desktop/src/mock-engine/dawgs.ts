/**
 * Dawgs in the mock engine (Phase 6, milestone 1): the eight `dawg.*` methods and the roster's two
 * events, from memory. There are none to start with, so nothing that exists changes, unless a test
 * asks for one of the teams in dawg-team.ts. Milestone 4 adds the order and images.
 *
 * It keeps to the engine's rules with the protocol's own checks (dawgs.ts there). The starting
 * roles are the engine's but for the instructions, which stand in for its longer ones
 * (../engine-host/mock-dawgs.test.ts compares the two).
 *
 * No Node APIs (the mock runs in a browser tab too).
 */
import {
  checkDawgLine,
  DAWG_LIMITS,
  type Dawg,
  type DawgField,
  type DawgListResult,
  type DawgMemoryChange,
  type DawgPicture,
  type DawgRunBudgets,
  type DawgRunInfo,
  type DawgStartingRole,
  dawgHandleFromName,
  dawgHandleProblem,
  ErrorCodes,
  freeDawgColor,
  type MethodResult,
  type ParsedParams,
  type RosterEvent,
  RpcError,
  type UnreadableDawg,
  writtenDawgHandle,
} from "@dawg/protocol";
import { MockDawgMemory } from "./dawg-memory.ts";
import { type GivenMockDawg, mockProposal, PEPPER, type ProposalDawgs } from "./dawg-proposals.ts";
import { type MockTeamName, mockTeam } from "./dawg-team.ts";

const FILES_AND_WEB = ["Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"];

export const MOCK_STARTING_ROLES: readonly DawgStartingRole[] = [
  {
    id: "lead",
    role: "Lead",
    description: "Splits work among the others and brings the answers together.",
    instructions: "You split a piece of work, see it through and bring back one answer.\n",
    tools: "all",
    picture: { kind: "drawing", drawing: "shepherd", color: "orange" },
    names: ["Rex", "Duke", "Sadie"],
  },
  {
    id: "researcher",
    role: "Researcher",
    description: "Finds and reads sources, and says where each fact came from.",
    instructions: "You find things out, and you say how you know.\n",
    tools: FILES_AND_WEB,
    picture: { kind: "drawing", drawing: "hound", color: "blue" },
    names: ["Scout", "Finn", "Nell"],
  },
  {
    id: "writer",
    role: "Writer",
    description: "Drafts and edits in your voice: release notes, posts, emails.",
    instructions: "You draft and edit text so that it sounds like the person who will sign it.\n",
    tools: FILES_AND_WEB,
    picture: { kind: "drawing", drawing: "spaniel", color: "yellow" },
    names: ["Biscuit", "Poppy", "Wren"],
  },
  {
    id: "reviewer",
    role: "Reviewer",
    description: "Reads work and says what is wrong with it, the most serious first.",
    instructions: "You read work and say what is wrong with it.\n",
    tools: [...FILES_AND_WEB, "Bash"],
    picture: { kind: "drawing", drawing: "terrier", color: "purple" },
    names: ["Juniper", "Olive", "Tilly"],
  },
  {
    id: "planner",
    role: "Planner",
    description: "Turns a goal into steps, and keeps the list up to date.",
    instructions: "You turn a goal into steps someone can follow, and you keep the list true.\n",
    tools: FILES_AND_WEB,
    picture: { kind: "drawing", drawing: "poodle", color: "pink" },
    names: ["Hazel", "Otis", "June"],
  },
  {
    id: "builder",
    role: "Builder",
    description: "Writes and runs code in its own folder, and tests it before it reports.",
    instructions: "You write code, and you run it.\n",
    tools: "all",
    picture: { kind: "drawing", drawing: "bulldog", color: "green" },
    names: ["Moose", "Tank", "Daisy"],
  },
];

interface MockDawg {
  dawg: Dawg;
  instructions: string;
}

type Watcher = (event: RosterEvent) => void;

/** `field`: the one it is about, as the engine says it in the error's data. */
function refuse(message: string, field?: DawgField): never {
  throw new RpcError(
    ErrorCodes.InvalidParams,
    message,
    field === undefined ? undefined : { field },
  );
}

function line(what: "name" | "role" | "description", text: string, max: number): string {
  const checked = checkDawgLine(text, max);
  if (checked.ok) return checked.line;
  const { problem } = checked;
  return refuse(
    problem.kind === "empty"
      ? `The ${what} is empty.`
      : problem.kind === "too-long"
        ? `The ${what} has ${problem.characters} characters. The most is ${problem.max}.`
        : `The ${what} holds a character that hides or reorders text.`,
    what,
  );
}

export class MockDawgs {
  readonly #now: () => number;
  /** In the order they were made. */
  readonly #dawgs = new Map<string, MockDawg>();
  readonly #seqs = new Map<string, number>();
  readonly #watchers = new Map<object, Watcher>();
  /** Milestone 2: what a dawg with a chat at work is doing, or needs (dawg-chats.ts). */
  readonly #shown = new Map<string, [Dawg["state"], string]>();
  /** Milestone 4: folders that cannot be read, the images by dawg, and the roster's order. */
  readonly #unreadable = new Map<string, UnreadableDawg>();
  readonly #images = new Map<string, string>();
  #order: string[] = [];
  /** Milestone 6: how far a chain of handoffs reaches. */
  #hops = 1;
  /** Milestone 12: "Pause all", the default limits on runs, and each dawg's own. */
  #pauseAll = false;
  /** Milestone 16: on battery with "Pause on battery" on: no run starts by itself. */
  #onBattery = false;
  #budgets: DawgRunBudgets = {};
  readonly #ownBudgets = new Map<string, DawgRunBudgets>();
  #made = 0;
  /** Milestone 9: dawgs exported, by the folder they were written to. */
  readonly #exports = new Map<string, MockDawg>();
  /** Milestone 5: their notes, changes and About you (dawg-memory.ts). */
  readonly memory: MockDawgMemory;
  /** Milestone 5: tells a chat open here what became of a change made in it. */
  tellChat: (sessionId: string, dawgId: string, change: DawgMemoryChange) => void = () => {};

  constructor(now: () => number, team: MockTeamName | null = null) {
    this.#now = now;
    this.memory = new MockDawgMemory(
      {
        now,
        check: (dawgId) => {
          this.#find(dawgId);
        },
        told: (dawgId) =>
          this.#tell((base) => ({ event: "dawg.memoryChanged", payload: base }), dawgId),
        tellChat: (sessionId, dawgId, change) => this.tellChat(sessionId, dawgId, change),
      },
      team,
    );
    if (team === null) return;
    const { dawgs, unreadable } = mockTeam(team, now());
    for (const { dawg, instructions, shown } of dawgs) {
      this.#dawgs.set(dawg.id, { dawg, instructions });
      if (shown !== null) this.#shown.set(dawg.id, shown);
    }
    for (const dawg of unreadable) this.#unreadable.set(dawg.id, dawg);
  }

  list(): DawgListResult {
    return {
      dawgs: [...this.#dawgs.values()].map(({ dawg }) => dawg),
      unreadable: [...this.#unreadable.values()],
    };
  }

  settings(): MethodResult<"dawg.settings"> {
    return {
      settings: {
        order: [...this.#order],
        hopsPerChain: this.#hops,
        pauseAll: this.#pauseAll,
        budgets: { ...this.#budgets },
      },
      problem: null,
      // Milestone 16: the mock runs its dawgs' work itself; there is no other process.
      host: { here: true, holder: null, problem: null, onBattery: this.#onBattery },
    };
  }

  /** Milestone 16: the battery's hold on runs that start by themselves. */
  holdForBattery(on: boolean): void {
    this.#onBattery = on;
  }

  setSettings({
    order,
    hopsPerChain,
    pauseAll,
    budgets,
  }: ParsedParams<"dawg.setSettings">): MethodResult<"dawg.settings"> {
    if (order !== undefined) this.#order = [...new Set(order)];
    if (hopsPerChain !== undefined) this.#hops = hopsPerChain;
    if (pauseAll !== undefined) this.#pauseAll = pauseAll;
    if (budgets !== undefined) this.#budgets = { ...budgets };
    return this.settings();
  }

  /** Milestone 12: a run of a dawg's, to the roster's watchers (dawg-runs.ts). */
  tellRun(dawgId: string, run: DawgRunInfo): void {
    this.#tell((base) => ({ event: "dawg.run.updated", payload: { ...base, run } }), dawgId);
  }

  /** Milestone 15: a dawg's jobs changed, to the roster's watchers (dawg-jobs.ts). */
  tellJobs(dawgId: string): void {
    this.#tell((base) => ({ event: "dawg.jobsChanged", payload: base }), dawgId);
  }

  picture(dawgId: string): MethodResult<"dawg.picture"> {
    const { dawg } = this.#find(dawgId);
    const image = dawg.picture.kind === "image" ? this.#images.get(dawgId) : undefined;
    return { image: image ?? null };
  }

  /** The image as it came: the engine's own checks are not repeated here. */
  setPicture({ dawgId, image }: ParsedParams<"dawg.setPicture">): { dawg: Dawg } {
    const { dawg, instructions } = this.#find(dawgId);
    if (!image.startsWith("iVBORw0KGgo")) {
      refuse(
        "The picture cannot be used. Choose a PNG or a JPEG that opens in Preview, and try again.",
        "picture",
      );
    }
    this.#images.set(dawgId, image);
    let hash = 0xcbf29ce484222325n;
    for (const character of image) {
      hash = ((hash ^ BigInt(character.charCodeAt(0))) * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    const picture: DawgPicture = { kind: "image", id: hash.toString(16).padStart(16, "0") };
    return this.#keep({ ...dawg, picture, updatedAt: this.#now() }, instructions);
  }

  /** The list, and from then on every change, to one connection until `unwatch`. */
  watch(connection: object, watcher: Watcher): MethodResult<"dawg.watch"> {
    this.#watchers.set(connection, watcher);
    const lastSeqs = Object.fromEntries([...this.#seqs].filter(([id]) => this.#dawgs.has(id)));
    return { ...this.list(), lastSeqs };
  }

  unwatch(connection: object): void {
    this.#watchers.delete(connection);
  }

  get(dawgId: string): MethodResult<"dawg.get"> {
    const unreadable = this.#unreadable.get(dawgId);
    if (unreadable !== undefined) throw new RpcError(ErrorCodes.InvalidState, unreadable.message);
    return {
      ...this.#find(dawgId),
      instructionsProblem: null,
      budgets: { ...(this.#ownBudgets.get(dawgId) ?? {}) },
    };
  }

  create(params: ParsedParams<"dawg.create">): { dawg: Dawg } {
    if (this.#dawgs.size + this.#unreadable.size >= DAWG_LIMITS.dawgs) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `There are ${DAWG_LIMITS.dawgs} dawgs, the most dawg-code keeps. Delete one first.`,
      );
    }
    const name = line("name", params.name, DAWG_LIMITS.nameCharacters);
    const from = this.#source(params.from);
    const role = params.role ?? from?.role;
    const description = params.description ?? from?.description;
    if (role === undefined || description === undefined) {
      return refuse(
        `Say what ${name} is for: give a role and a description.`,
        role === undefined ? "role" : "description",
      );
    }
    this.#made += 1;
    const id = `d-${this.#made.toString(36).padStart(8, "0")}`;
    const at = this.#now();
    const dawg: Dawg = {
      id,
      handle:
        params.handle === undefined
          ? dawgHandleFromName(name, this.#handles())
          : this.#handle(params.handle),
      name,
      role: line("role", role, DAWG_LIMITS.roleCharacters),
      description: line("description", description, DAWG_LIMITS.descriptionCharacters),
      picture: params.picture ?? this.#picture(from?.picture),
      state: "resting",
      stateDetail: null,
      mode: "default",
      tools: params.tools ?? from?.tools ?? "all",
      skills: params.skills ?? from?.skills ?? "all",
      model: params.model ?? null,
      effort: params.effort ?? null,
      paused: false,
      createdAt: at,
      updatedAt: at,
    };
    const instructions = params.instructions ?? from?.instructions ?? "";
    return this.#keep(dawg, this.#instructions(instructions));
  }

  // Milestone 9: what a dawg suggests, and a dawg as files (./dawg-proposals.ts). --------------

  /** What the proposals need to know of the dawgs here. */
  proposals(): ProposalDawgs {
    return {
      handles: () => this.#handles(),
      names: () => [...this.#dawgs.values()].map(({ dawg }) => dawg.name),
      colors: () =>
        [...this.#dawgs.values()].flatMap(({ dawg }) =>
          dawg.picture.kind === "drawing" ? [dawg.picture.color] : [],
        ),
      count: () => this.#dawgs.size + this.#unreadable.size,
      current: (dawgId) => {
        const found = this.#dawgs.get(dawgId);
        if (found === undefined) return null;
        const { name, role, description } = found.dawg;
        return { name, role, description, instructions: found.instructions };
      },
    };
  }

  /** No files here: an export is kept by its folder, which must be named whole. */
  export({ dawgId, folder }: ParsedParams<"dawg.export">): MethodResult<"dawg.export"> {
    if (!folder.startsWith("/")) return refuse("Choose a folder by its whole path, from /.");
    const { dawg, instructions } = this.#find(dawgId);
    const at = this.#exports.has(folder) ? `${folder.replace(/\/+$/, "")}/${dawg.handle}` : folder;
    this.#exports.set(at, { dawg, instructions });
    return { folder: at };
  }

  /** What a folder exported here holds; any other holds the mockup's Pepper. Nothing is made. */
  importPreview({
    folder,
  }: ParsedParams<"dawg.importPreview">): MethodResult<"dawg.importPreview"> {
    const exported = this.#exports.get(folder);
    const given: GivenMockDawg =
      exported === undefined
        ? { ...PEPPER, grants: [] }
        : {
            name: exported.dawg.name,
            handle: exported.dawg.handle,
            role: exported.dawg.role,
            description: exported.dawg.description,
            instructions: exported.instructions,
            tools: exported.dawg.tools,
            skills: exported.dawg.skills,
            picture: exported.dawg.picture.kind === "drawing" ? exported.dawg.picture : null,
            grants: [],
          };
    return { proposal: mockProposal(given, this.proposals(), null) };
  }

  update({ dawgId, budgets, ...edit }: ParsedParams<"dawg.update">): { dawg: Dawg } {
    const { dawg, instructions } = this.#find(dawgId);
    // Milestone 12: limits of its own; null puts one back to the default.
    if (budgets !== undefined) {
      const own: Record<string, number> = { ...(this.#ownBudgets.get(dawgId) ?? {}) };
      for (const [name, value] of Object.entries(budgets)) {
        if (value === null) delete own[name];
        else if (value !== undefined) own[name] = value;
      }
      this.#ownBudgets.set(dawgId, own);
    }
    const next = { ...dawg, ...edit };
    const paused = next.paused;
    return this.#keep(
      {
        ...next,
        name: line("name", next.name, DAWG_LIMITS.nameCharacters),
        role: line("role", next.role, DAWG_LIMITS.roleCharacters),
        description: line("description", next.description, DAWG_LIMITS.descriptionCharacters),
        handle: edit.handle === undefined ? dawg.handle : this.#handle(edit.handle, dawg.handle),
        ...this.#state(dawgId, paused),
        updatedAt: this.#now(),
      },
      instructions,
    );
  }

  setInstructions(dawgId: string, instructions: string): { dawg: Dawg } {
    const { dawg } = this.#find(dawgId);
    return this.#keep({ ...dawg, updatedAt: this.#now() }, this.#instructions(instructions));
  }

  /** Milestone 13: whether a run of this dawg may start: it is there and unpaused, as are all. */
  mayRun(dawgId: string): boolean {
    const found = this.#dawgs.get(dawgId);
    return found !== undefined && !found.dawg.paused && !this.#pauseAll && !this.#onBattery;
  }

  /** Milestone 13: whether the dawg itself is paused. */
  isPaused(dawgId: string): boolean {
    return this.#dawgs.get(dawgId)?.dawg.paused === true;
  }

  /** A dawg's state from its chats; null when none is at work. Told only when it changes. */
  show(dawgId: string, shown: [Dawg["state"], string] | null): void {
    const found = this.#dawgs.get(dawgId);
    if (found === undefined) return;
    if (shown === null) this.#shown.delete(dawgId);
    else this.#shown.set(dawgId, shown);
    const next = this.#state(dawgId, found.dawg.paused);
    if (next.state === found.dawg.state && next.stateDetail === found.dawg.stateDetail) return;
    this.#keep({ ...found.dawg, ...next }, found.instructions);
  }

  /** Milestone 15: when its first job that is not paused is due; undefined when none (dawg-jobs.ts). */
  setNextJobAt(dawgId: string, at: number | undefined): void {
    const found = this.#dawgs.get(dawgId);
    if (found === undefined || found.dawg.nextJobAt === at) return;
    const { nextJobAt: _before, ...dawg } = found.dawg;
    this.#keep(at === undefined ? dawg : { ...dawg, nextJobAt: at }, found.instructions);
  }

  #state(dawgId: string, paused: boolean): Pick<Dawg, "state" | "stateDetail"> {
    const [state, stateDetail] = this.#shown.get(dawgId) ?? [paused ? "paused" : "resting", null];
    return { state, stateDetail };
  }

  delete(dawgId: string): Record<string, never> {
    if (!this.#unreadable.delete(dawgId)) this.#find(dawgId);
    this.#images.delete(dawgId);
    this.memory.forget(dawgId);
    this.#dawgs.delete(dawgId);
    this.#shown.delete(dawgId);
    this.#tell((base) => ({ event: "dawg.removed", payload: base }), dawgId);
    return {};
  }

  // ---------------------------------------------------------------------------------------------

  #find(dawgId: string): MockDawg {
    return this.#dawgs.get(dawgId) ?? refuse(`There is no dawg with the id ${dawgId}.`);
  }

  #source(
    from: ParsedParams<"dawg.create">["from"],
  ): (Omit<DawgStartingRole, "id"> & { skills?: Dawg["skills"] }) | null {
    if (from === undefined) return null;
    if (from.kind === "dawg") {
      const { dawg, instructions } = this.#find(from.dawgId);
      const { role, description, tools, skills } = dawg;
      return { role, description, tools, skills, instructions };
    }
    const role = MOCK_STARTING_ROLES.find(({ id }) => id === from.id);
    return role ?? refuse(`There is no starting role “${from.id}”.`);
  }

  #instructions(text: string): string {
    const bytes = new TextEncoder().encode(text).length;
    if (bytes <= DAWG_LIMITS.instructionsBytes) return text;
    return refuse(
      `The instructions are ${Math.ceil(bytes / 1024)} KB. The most is ${DAWG_LIMITS.instructionsBytes / 1024} KB.`,
      "instructions",
    );
  }

  #handles(): Set<string> {
    const all = [
      ...[...this.#dawgs.values()].map(({ dawg }) => dawg),
      ...this.#unreadable.values(),
    ];
    return new Set(all.flatMap(({ handle }) => (handle === null ? [] : [handle])));
  }

  #handle(text: string, own?: string): string {
    const handle = writtenDawgHandle(text);
    if (dawgHandleProblem(handle) !== null) {
      return refuse(`“${text}” cannot be a handle.`, "handle");
    }
    if (handle !== own && this.#handles().has(handle)) {
      return refuse(`@${handle} is taken. Choose another handle.`, "handle");
    }
    return handle;
  }

  /** The starting role's drawing, or the app's mark, in a colour that is free where one is. */
  #picture(role?: Extract<DawgPicture, { kind: "drawing" }>): DawgPicture {
    const used = [...this.#dawgs.values()].flatMap(({ dawg }) =>
      dawg.picture.kind === "drawing" ? [dawg.picture.color] : [],
    );
    const color = freeDawgColor(used, role?.color);
    return { kind: "drawing", drawing: role?.drawing ?? "mark", color };
  }

  #keep(dawg: Dawg, instructions: string): { dawg: Dawg } {
    this.#dawgs.set(dawg.id, { dawg, instructions });
    this.#tell(
      (base) => ({ event: "dawg.updated", payload: { ...base, dawg, unreadable: null } }),
      dawg.id,
    );
    return { dawg };
  }

  #tell(
    event: (base: { dawgId: string; seq: number; time: number }) => RosterEvent,
    dawgId: string,
  ): void {
    // As in the engine, where nobody is told there is nothing to number.
    if (this.#watchers.size === 0) return;
    const seq = (this.#seqs.get(dawgId) ?? 0) + 1;
    this.#seqs.set(dawgId, seq);
    const told = event({ dawgId, seq, time: this.#now() });
    for (const watcher of [...this.#watchers.values()]) watcher(told);
  }
}
