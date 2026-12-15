/**
 * Dawgs in the mock engine (Phase 6, milestone 1): the eight `dawg.*` methods and the roster's two
 * events, from memory. There are none to start with, so nothing that exists changes.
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
  type DawgListResult,
  type DawgPicture,
  type DawgStartingRole,
  dawgHandleFromName,
  dawgHandleProblem,
  ErrorCodes,
  type MethodResult,
  type ParsedParams,
  type RosterEvent,
  RpcError,
  SubagentColorSchema,
  writtenDawgHandle,
} from "@dawg/protocol";

const FILES_AND_WEB = ["Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"];

export const MOCK_STARTING_ROLES: readonly DawgStartingRole[] = [
  {
    id: "lead",
    role: "Lead",
    description:
      "Splits a piece of work into parts and brings the results together in one answer. Ask it when a job is bigger than one task.",
    instructions: "You split a piece of work, see it through and bring back one answer.\n",
    tools: "all",
  },
  {
    id: "researcher",
    role: "Researcher",
    description:
      "Finds and reads sources, and says where each fact came from. Ask it when you need facts you can check.",
    instructions: "You find things out, and you say how you know.\n",
    tools: FILES_AND_WEB,
  },
  {
    id: "writer",
    role: "Writer",
    description:
      "Drafts and edits letters, posts and pages. Ask it for a first draft, or to tidy one you have.",
    instructions: "You draft and edit text so that it sounds like the person who will sign it.\n",
    tools: FILES_AND_WEB,
  },
  {
    id: "reviewer",
    role: "Reviewer",
    description:
      "Reads work and says what is wrong with it, the most serious first. Ask it before something goes out.",
    instructions: "You read work and say what is wrong with it.\n",
    tools: [...FILES_AND_WEB, "Bash"],
  },
  {
    id: "planner",
    role: "Planner",
    description:
      "Turns a goal into steps and keeps the list up to date. Ask it when a goal needs a plan, or a plan has slipped.",
    instructions: "You turn a goal into steps someone can follow, and you keep the list true.\n",
    tools: FILES_AND_WEB,
  },
  {
    id: "builder",
    role: "Builder",
    description:
      "Writes and runs code, and tests it before it reports. Ask it to build, fix or change something.",
    instructions: "You write code, and you run it.\n",
    tools: "all",
  },
];

interface MockDawg {
  dawg: Dawg;
  instructions: string;
}

type Watcher = (event: RosterEvent) => void;

function refuse(message: string): never {
  throw new RpcError(ErrorCodes.InvalidParams, message);
}

function line(what: string, text: string, max: number): string {
  const checked = checkDawgLine(text, max);
  if (checked.ok) return checked.line;
  const { problem } = checked;
  return refuse(
    problem.kind === "empty"
      ? `The ${what} is empty.`
      : problem.kind === "too-long"
        ? `The ${what} has ${problem.characters} characters. The most is ${problem.max}.`
        : `The ${what} holds a character that hides or reorders text.`,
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
  #made = 0;

  constructor(now: () => number) {
    this.#now = now;
  }

  list(): DawgListResult {
    return { dawgs: [...this.#dawgs.values()].map(({ dawg }) => dawg), unreadable: [] };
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
    return { ...this.#find(dawgId), instructionsProblem: null };
  }

  create(params: ParsedParams<"dawg.create">): { dawg: Dawg } {
    if (this.#dawgs.size >= DAWG_LIMITS.dawgs) {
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
      return refuse(`Say what ${name} is for: give a role and a description.`);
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
      picture: params.picture ?? this.#picture(),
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
    return this.#keep(dawg, params.instructions ?? from?.instructions ?? "");
  }

  update({ dawgId, ...edit }: ParsedParams<"dawg.update">): { dawg: Dawg } {
    const { dawg, instructions } = this.#find(dawgId);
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
    return this.#keep({ ...this.#find(dawgId).dawg, updatedAt: this.#now() }, instructions);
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

  #state(dawgId: string, paused: boolean): Pick<Dawg, "state" | "stateDetail"> {
    const [state, stateDetail] = this.#shown.get(dawgId) ?? [paused ? "paused" : "resting", null];
    return { state, stateDetail };
  }

  delete(dawgId: string): Record<string, never> {
    this.#find(dawgId);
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
      return { ...dawg, instructions };
    }
    const role = MOCK_STARTING_ROLES.find(({ id }) => id === from.id);
    return role ?? refuse(`There is no starting role “${from.id}”.`);
  }

  #handles(): Set<string> {
    return new Set([...this.#dawgs.values()].map(({ dawg }) => dawg.handle));
  }

  #handle(text: string, own?: string): string {
    const handle = writtenDawgHandle(text);
    if (dawgHandleProblem(handle) !== null) return refuse(`“${text}” cannot be a handle.`);
    if (handle !== own && this.#handles().has(handle)) {
      return refuse(`@${handle} is taken. Choose another handle.`);
    }
    return handle;
  }

  /** The app's mark, in a colour no more dawgs have than any other. */
  #picture(): DawgPicture {
    const used = [...this.#dawgs.values()].map(({ dawg }) =>
      dawg.picture.kind === "drawing" ? dawg.picture.color : null,
    );
    const count = (color: string) => used.filter((other) => other === color).length;
    const [color = "blue"] = [...SubagentColorSchema.options].sort((a, b) => count(a) - count(b));
    return { kind: "drawing", drawing: "mark", color };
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
