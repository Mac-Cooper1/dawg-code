/**
 * The Workspace view of a dawg (Phase 6, milestone 17; dawgs/WorkspaceView.tsx): what
 * `dawg.workspace` gives, the branch each copy shows and what it holds, one file's changes at a
 * time, and the person's two acts there: making a copy of one of their repositories, and bringing a
 * branch of one into their repository.
 *
 * - The view is read when it shows, and again on the person's word ("Measure again") and after
 *   either act. Nothing is read for a dawg whose Workspace never shows.
 * - Each copy shows a branch: the one the person picked, else the one it has out if it holds work,
 *   else the first that does. What it holds is read when it shows.
 * - Bringing a branch in sends the name and the commit the person was shown on the question, so
 *   what arrives is what they said yes to, or nothing.
 */
import type {
  DawgClone,
  DawgWorkspace,
  MethodName,
  MethodParams,
  MethodResult,
} from "@dawg/protocol";

export type BranchRead = MethodResult<"dawg.clone.branch">;
export type DiffRead = MethodResult<"dawg.clone.diff">;
export type Brought = MethodResult<"dawg.clone.bring">["brought"];

/** Something read from the engine: while it comes, once it came, or why it did not. */
export interface Loaded<T> {
  phase: "reading" | "ready" | "failed";
  value: T | null;
  problem: string | null;
}

export interface DawgWorkspaceState {
  workspace: Loaded<DawgWorkspace>;
  /** The branch each copy shows, by the copy's name. */
  picked: Readonly<Record<string, string>>;
  /** What each branch holds, by `branchKey`. */
  branches: Readonly<Record<string, Loaded<BranchRead>>>;
  /** The file whose changes show in each copy, by the copy's name. */
  open: Readonly<Record<string, string>>;
  /** A file's changes, by `diffKey`. */
  diffs: Readonly<Record<string, Loaded<DiffRead>>>;
  /** A repository the person chose, waiting for their yes to the copy. */
  copying: { source: string; busy: boolean; problem: string | null } | null;
  /** The branch the person is asked about bringing in, as they were shown it. */
  bringing: {
    clone: string;
    branch: string;
    commit: string;
    as: string;
    busy: boolean;
    problem: string | null;
  } | null;
  /** What was brought in while this window showed it, by copy. */
  brought: Readonly<Record<string, Brought>>;
}

export type WorkspaceState = Readonly<Record<string, DawgWorkspaceState>>;
export const NO_WORKSPACES: WorkspaceState = {};

export const NO_WORKSPACE: DawgWorkspaceState = {
  workspace: { phase: "reading", value: null, problem: null },
  picked: {},
  branches: {},
  open: {},
  diffs: {},
  copying: null,
  bringing: null,
  brought: {},
};

export function branchKey(clone: string, branch: string): string {
  return `${clone}\u0000${branch}`;
}

/** A file's changes in a commit of a copy: the branch's commit as it was read. */
export function diffKey(clone: string, commit: string, path: string): string {
  return `${clone}\u0000${commit}\u0000${path}`;
}

/** The branch a copy shows: the person's pick, else the one it has out with work, else any work. */
export function shownBranch(state: DawgWorkspaceState, clone: DawgClone): string | null {
  const picked = state.picked[clone.name];
  if (picked !== undefined && clone.branches.some((b) => b.name === picked)) return picked;
  const current = clone.branches.find((b) => b.current);
  if (current !== undefined && (current.commits ?? 0) > 0) return current.name;
  const working = clone.branches.find((b) => (b.commits ?? 0) > 0);
  return working?.name ?? current?.name ?? clone.branches[0]?.name ?? null;
}

export function withoutWorkspace(state: WorkspaceState, dawgId: string): WorkspaceState {
  if (!(dawgId in state)) return state;
  const { [dawgId]: _gone, ...rest } = state;
  return rest;
}

export interface WorkspaceActions {
  /** Reads the Workspace view of a dawg: its home measured now, its files and its copies. */
  readDawgWorkspace(dawgId: string): Promise<void>;
  /** Shows a branch of a copy, and reads what it holds. */
  pickDawgBranch(dawgId: string, clone: string, branch: string): Promise<void>;
  /** Shows a file's changes on the branch a copy shows, or hides them when they show. */
  toggleDawgChange(dawgId: string, clone: string, path: string): Promise<void>;
  /** Asks the system for one of the person's repositories to copy. Nothing is made yet. */
  chooseDawgRepository(dawgId: string): Promise<void>;
  /** Makes the copy of the repository chosen, on the person's yes. */
  makeDawgCopy(dawgId: string): Promise<void>;
  cancelDawgCopy(dawgId: string): void;
  /** Asks the person whether to bring the branch a copy shows into their repository. */
  askBringDawgBranch(dawgId: string, clone: string): void;
  /** Brings it in, as the person was shown it. */
  bringDawgBranch(dawgId: string): Promise<void>;
  cancelBringDawgBranch(dawgId: string): void;
  /** Opens its home in Finder. */
  revealDawgHome(dawgId: string): Promise<void>;
}

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

export interface WorkspaceDeps {
  get(): WorkspaceState;
  set(next: WorkspaceState): void;
  request: Request;
  sentence(error: unknown): string;
  /** The system's folder picker; null when the person cancelled. */
  chooseFolder(title: string): Promise<string | null>;
  /** Main opens a dawg's home in Finder, by its id. */
  reveal(dawgId: string): Promise<void>;
  notice(text: string): void;
  /** Words for the picker's title. */
  chooseTitle(dawgId: string): string;
}

export interface WorkspaceRuntime {
  actions: WorkspaceActions;
  /** The dawg whose Workspace view shows, or null: it is read each time it comes to show. */
  follow(dawgId: string | null): void;
  /** The engine is back: the view is read again. */
  reconnected(): void;
}

export function createWorkspaceRuntime(deps: WorkspaceDeps): WorkspaceRuntime {
  const { get, set, request, sentence } = deps;
  /** The dawg whose view showed when last looked. */
  let shown: string | null = null;
  const reading = new Set<string>();

  const changeDawg = (dawgId: string, next: (state: DawgWorkspaceState) => DawgWorkspaceState) => {
    const all = get();
    const before = all[dawgId] ?? NO_WORKSPACE;
    const after = next(before);
    if (after !== before) set({ ...all, [dawgId]: after });
  };

  async function readBranch(dawgId: string, clone: string, branch: string): Promise<void> {
    const key = branchKey(clone, branch);
    changeDawg(dawgId, (state) => ({
      ...state,
      branches: {
        ...state.branches,
        [key]: { phase: "reading", value: state.branches[key]?.value ?? null, problem: null },
      },
    }));
    try {
      const value = await request("dawg.clone.branch", { dawgId, clone, branch });
      changeDawg(dawgId, (state) => ({
        ...state,
        branches: { ...state.branches, [key]: { phase: "ready", value, problem: null } },
      }));
    } catch (error) {
      changeDawg(dawgId, (state) => ({
        ...state,
        branches: {
          ...state.branches,
          [key]: { phase: "failed", value: null, problem: sentence(error) },
        },
      }));
    }
  }

  async function readWorkspace(dawgId: string): Promise<void> {
    if (reading.has(dawgId)) return;
    reading.add(dawgId);
    changeDawg(dawgId, (state) => ({
      ...state,
      workspace: { ...state.workspace, phase: "reading", problem: null },
    }));
    try {
      const value = await request("dawg.workspace", { dawgId });
      // What a branch held, and its files' changes, may have changed since: read again.
      changeDawg(dawgId, (state) => ({
        ...state,
        workspace: { phase: "ready", value, problem: null },
        branches: {},
        diffs: {},
        open: {},
      }));
      const state = get()[dawgId] ?? NO_WORKSPACE;
      await Promise.all(
        value.clones.flatMap((clone) => {
          const branch = clone.problem === null ? shownBranch(state, clone) : null;
          return branch === null ? [] : [readBranch(dawgId, clone.name, branch)];
        }),
      );
    } catch (error) {
      changeDawg(dawgId, (state) => ({
        ...state,
        workspace: { ...state.workspace, phase: "failed", problem: sentence(error) },
      }));
    } finally {
      reading.delete(dawgId);
    }
  }

  const actions: WorkspaceActions = {
    readDawgWorkspace: (dawgId) => readWorkspace(dawgId),

    async pickDawgBranch(dawgId, clone, branch) {
      changeDawg(dawgId, (state) => {
        const { [clone]: _closed, ...open } = state.open;
        return { ...state, picked: { ...state.picked, [clone]: branch }, open };
      });
      const loaded = (get()[dawgId] ?? NO_WORKSPACE).branches[branchKey(clone, branch)];
      if (loaded?.phase !== "ready") await readBranch(dawgId, clone, branch);
    },

    async toggleDawgChange(dawgId, clone, path) {
      const state = get()[dawgId] ?? NO_WORKSPACE;
      const copy = state.workspace.value?.clones.find((one) => one.name === clone);
      const branch = copy === undefined ? null : shownBranch(state, copy);
      // The changes of the commit the branch was read at: what would be brought in.
      const commit =
        branch === null
          ? undefined
          : state.branches[branchKey(clone, branch)]?.value?.branch.commit;
      if (branch === null || commit === undefined) return;
      if (state.open[clone] === path) {
        changeDawg(dawgId, (now) => {
          const { [clone]: _closed, ...open } = now.open;
          return { ...now, open };
        });
        return;
      }
      changeDawg(dawgId, (now) => ({ ...now, open: { ...now.open, [clone]: path } }));
      const key = diffKey(clone, commit, path);
      if (state.diffs[key]?.phase === "ready") return;
      changeDawg(dawgId, (now) => ({
        ...now,
        diffs: { ...now.diffs, [key]: { phase: "reading", value: null, problem: null } },
      }));
      try {
        const value = await request("dawg.clone.diff", { dawgId, clone, commit, path });
        changeDawg(dawgId, (now) => ({
          ...now,
          diffs: { ...now.diffs, [key]: { phase: "ready", value, problem: null } },
        }));
      } catch (error) {
        changeDawg(dawgId, (now) => ({
          ...now,
          diffs: {
            ...now.diffs,
            [key]: { phase: "failed", value: null, problem: sentence(error) },
          },
        }));
      }
    },

    async chooseDawgRepository(dawgId) {
      const source = await deps.chooseFolder(deps.chooseTitle(dawgId));
      if (source === null) return;
      changeDawg(dawgId, (state) => ({
        ...state,
        copying: { source, busy: false, problem: null },
      }));
    },

    async makeDawgCopy(dawgId) {
      const copying = (get()[dawgId] ?? NO_WORKSPACE).copying;
      if (copying === null || copying.busy) return;
      changeDawg(dawgId, (state) => ({
        ...state,
        copying: { source: copying.source, busy: true, problem: null },
      }));
      try {
        await request("dawg.clone.make", { dawgId, source: copying.source });
        // No branch is picked for the person: the copy shows the one with work as it comes.
        changeDawg(dawgId, (state) => ({ ...state, copying: null }));
        await readWorkspace(dawgId);
      } catch (error) {
        changeDawg(dawgId, (state) => ({
          ...state,
          copying: { source: copying.source, busy: false, problem: sentence(error) },
        }));
      }
    },

    cancelDawgCopy(dawgId) {
      changeDawg(dawgId, (state) =>
        state.copying === null || state.copying.busy ? state : { ...state, copying: null },
      );
    },

    askBringDawgBranch(dawgId, clone) {
      const state = get()[dawgId] ?? NO_WORKSPACE;
      const copy = state.workspace.value?.clones.find((one) => one.name === clone);
      const name = copy === undefined ? null : shownBranch(state, copy);
      // What the person was shown: the branch as read, its commit and the name it arrives as.
      const read = name === null ? null : state.branches[branchKey(clone, name)]?.value;
      const commit = read?.branch.commit;
      const as = read?.branch.bringAs ?? null;
      if (name === null || commit === undefined || as === null) return;
      changeDawg(dawgId, (now) => ({
        ...now,
        bringing: { clone, branch: name, commit, as, busy: false, problem: null },
      }));
    },

    async bringDawgBranch(dawgId) {
      const bringing = (get()[dawgId] ?? NO_WORKSPACE).bringing;
      if (bringing === null || bringing.busy) return;
      changeDawg(dawgId, (state) => ({
        ...state,
        bringing: { ...bringing, busy: true, problem: null },
      }));
      try {
        const { brought } = await request("dawg.clone.bring", {
          dawgId,
          clone: bringing.clone,
          branch: bringing.branch,
          commit: bringing.commit,
          as: bringing.as,
        });
        changeDawg(dawgId, (state) => ({
          ...state,
          bringing: null,
          brought: { ...state.brought, [bringing.clone]: brought },
        }));
        await readWorkspace(dawgId);
      } catch (error) {
        changeDawg(dawgId, (state) => ({
          ...state,
          bringing: { ...bringing, busy: false, problem: sentence(error) },
        }));
      }
    },

    cancelBringDawgBranch(dawgId) {
      changeDawg(dawgId, (state) =>
        state.bringing === null || state.bringing.busy ? state : { ...state, bringing: null },
      );
    },

    async revealDawgHome(dawgId) {
      try {
        await deps.reveal(dawgId);
      } catch (error) {
        deps.notice(sentence(error));
      }
    },
  };

  return {
    actions,
    follow(dawgId) {
      if (dawgId !== null && dawgId !== shown) void readWorkspace(dawgId);
      shown = dawgId;
    },
    reconnected() {
      shown = null;
    },
  };
}
