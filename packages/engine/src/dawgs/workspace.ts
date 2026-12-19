/**
 * A dawg's workspace (Phase 6, milestone 17; the spec's "The workspace: a dawg's own computer"):
 * what the Workspace view shows, and the copies of the person's repositories in its home.
 *
 * - **The meter and the files** are one walk of the home, the walk a run's disk limit is measured
 *   by (`measureHome`): names and sizes only, no link followed, bounded. So the meter says what
 *   the limit sees, and the files' sizes add up to it.
 * - **A copy** is made by the person, in the dawg's sandbox (./clone-git.ts): nothing of the app's
 *   runs in a dawg's folder, and the repository is read as a folder granted for reading, so
 *   nothing in it is written. Making one grants that folder for reading when it was not (the dawg
 *   may fetch newer work from it); one the dawg may change is refused. Where the sandbox cannot run,
 *   no copy is made or read.
 * - **Bringing a branch in** (./bring.ts) is the person's click, and the only way a dawg's work
 *   reaches their repository.
 * - Where each copy came from is `clones.json` (./clones.ts), dawg-code's own file.
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import {
  BRANCH_NAME_PATTERN,
  DAWG_WORKSPACE_LIMITS,
  type DawgClone,
  type DawgCloneBranch,
  type DawgDiffLine,
  type DawgHomeFile,
  visibleText,
  type DawgWorkspace as Workspace,
} from "@dawg/protocol";
import { within } from "../permissions/confined.ts";
import type { EngineContext } from "../runtime/context.ts";
import { SessionSandbox } from "../sandbox/session.ts";
import { bringIn, hooksPathOf, isRepository } from "./bring.ts";
import { budgetsOf, type HomeMeasure, measureHome } from "./budgets.ts";
import type { DawgChats } from "./chats.ts";
import { CopyError, makeCopy, readBranch, readCopy, readDiff, removeCopy } from "./clone-git.ts";
import {
  bringName,
  type CloneRecord,
  lastBrought,
  readClones,
  withBrought,
  writeClones,
} from "./clones.ts";
import { Confinement, type ConfinementPlaces } from "./confinement.ts";
import { madeFolder } from "./folders.ts";
import { folderGrantProblem } from "./grants.ts";
import type { DawgRecord } from "./record.ts";
import { loadDawgSettings } from "./settings.ts";
import { DawgError, type DawgStore } from "./store.ts";
import { WORKSPACE } from "./words.ts";

export interface WorkspaceHost {
  ctx: Pick<EngineContext, "sandbox" | "storeRoot" | "homeDir">;
  store: DawgStore;
  chats: Pick<DawgChats, "grant">;
  /** The engine's wait for an answer, for the default limits (`budgetsOf`). */
  askWaitMs: number;
  now(): number;
  /** For tests: how a home is walked. */
  measure?: (home: string) => Promise<HomeMeasure>;
}

const refused = (message: string) => new DawgError("InvalidParams", message);

/** The dawg's sandbox, or why there is none. */
type Inside = { sandbox: SessionSandbox; problem: null } | { sandbox: null; problem: string };
/** Names tried for a copy's folder before giving up. */
const MAX_NAMES = 1000;

export class DawgWorkspace {
  readonly #host: WorkspaceHost;
  readonly #walks = new Map<string, Promise<HomeMeasure>>();
  /** One change to a dawg's copies at a time. */
  readonly #changing = new Map<string, Promise<unknown>>();

  constructor(host: WorkspaceHost) {
    this.#host = host;
  }

  #places(): ConfinementPlaces {
    return { dataRoot: this.#host.ctx.storeRoot, homeDir: this.#host.ctx.homeDir };
  }

  #folder(dawgId: string): string {
    return this.#host.store.folder(dawgId);
  }

  /** `work` after any change to the same dawg's copies under way here, and before the next. */
  async #inTurn<T>(dawgId: string, work: () => Promise<T>): Promise<T> {
    const before = this.#changing.get(dawgId) ?? Promise.resolve();
    const done = before.catch(() => {}).then(work);
    this.#changing.set(dawgId, done);
    try {
      return await done;
    } finally {
      if (this.#changing.get(dawgId) === done) this.#changing.delete(dawgId);
    }
  }

  /**
   * The dawg's sandbox, as its commands have it: its confinement, the person's own sandbox deny
   * lists and deny rules. Null, with why, where the sandbox cannot run.
   */
  async #sandbox(record: DawgRecord, confinement: Confinement): Promise<Inside> {
    const host = this.#host.ctx.sandbox;
    const availability = host.availability();
    if (!availability.available) {
      return {
        sandbox: null,
        problem: WORKSPACE.noSandbox(availability.reason ?? "The sandbox cannot run here."),
      };
    }
    const { settings } = await loadDawgSettings({
      cwd: confinement.home,
      home: confinement.home,
      homeDir: this.#host.ctx.homeDir,
      name: record.name,
    });
    const person = settings.sandbox;
    const deny = settings.permissions.deny;
    const sandbox = new SessionSandbox({
      host,
      settings: () => person,
      rules: () => confinement.rules({ allow: [], ask: [], deny }),
      homeDir: this.#host.ctx.homeDir,
      dataRoot: this.#host.ctx.storeRoot,
      confined: () => confinement.commands(person, { output: [], outsideText: false }),
    });
    return { sandbox, problem: null };
  }

  /**
   * The home walked now. Views asked for while a walk is under way share it: one walk at a time
   * per dawg, and none kept once it is over, so a copy made a moment ago is measured.
   */
  #measure(dawgId: string, home: string): Promise<HomeMeasure> {
    const going = this.#walks.get(dawgId);
    if (going !== undefined) return going;
    const done = (this.#host.measure ?? measureHome)(home).finally(() => {
      if (this.#walks.get(dawgId) === done) this.#walks.delete(dawgId);
    });
    this.#walks.set(dawgId, done);
    return done;
  }

  // The view -----------------------------------------------------------------------------------

  /** Everything the Workspace view shows, the home measured now. */
  async view(dawgId: string): Promise<Workspace> {
    const { record } = await this.#host.store.get(dawgId);
    const confinement = Confinement.of(record, this.#places());
    const home = confinement.home;
    const { settings } = await this.#host.store.settings();
    const budgets = budgetsOf(record, settings, this.#host.askWaitMs);
    const measuredAt = this.#host.now();
    const measured = await this.#measure(dawgId, home);
    const tops = [...(measured.tops ?? new Map()).entries()].sort(([a, x], [b, y]) =>
      (x.kind === "folder") !== (y.kind === "folder")
        ? x.kind === "folder"
          ? -1
          : 1
        : a.localeCompare(b),
    );
    const files: DawgHomeFile[] = tops
      .slice(0, DAWG_WORKSPACE_LIMITS.files)
      .map(([name, entry]) => ({ name: shown(name), kind: entry.kind, bytes: entry.bytes }));
    const read = await readClones(this.#folder(dawgId));
    const clones =
      read.clones.length === 0 ? [] : await this.#clonesOf(record, confinement, read.clones);
    return {
      home,
      disk: {
        bytes: measured.bytes,
        limit: budgets.homeBytes,
        complete: measured.complete,
        measuredAt,
      },
      files,
      more: Math.max(0, tops.length - files.length),
      folders: confinement.grants().folders,
      clones,
      clonesProblem: read.problem,
    };
  }

  async #clonesOf(
    record: DawgRecord,
    confinement: Confinement,
    clones: readonly CloneRecord[],
  ): Promise<DawgClone[]> {
    const inside = await this.#sandbox(record, confinement);
    // Review: side by side, so a copy slow to read holds up no other.
    return Promise.all(clones.map((clone) => this.#cloneOf(record, confinement, inside, clone)));
  }

  async #cloneOf(
    record: DawgRecord,
    confinement: Confinement,
    inside: Inside,
    clone: CloneRecord,
  ): Promise<DawgClone> {
    const folder = path.join(confinement.home, clone.name);
    const shape: DawgClone = {
      name: clone.name,
      folder,
      source: clone.source,
      sourceBranch: clone.sourceBranch,
      base: clone.base,
      madeAt: clone.madeAt,
      problem: null,
      current: null,
      branches: [],
      uncommitted: null,
      leftOut: [],
      leftOutMore: 0,
    };
    if (!(await isFolder(folder))) return { ...shape, problem: WORKSPACE.copyGone };
    if (inside.sandbox === null) return { ...shape, problem: inside.problem };
    try {
      const state = await readCopy(inside.sandbox, folder, clone.base);
      return {
        ...shape,
        current: state.current === null ? null : shown(state.current),
        branches: state.branches.map((branch) =>
          this.#branchOf(record, clone, {
            ...branch,
            current: branch.name === state.current,
          }),
        ),
        uncommitted: state.uncommitted,
        leftOut: state.leftOut,
        leftOutMore: state.leftOutMore,
      };
    } catch (error) {
      return { ...shape, problem: problemOf(error) };
    }
  }

  #branchOf(
    record: DawgRecord,
    clone: CloneRecord,
    branch: { name: string; commit: string; commits: number | null; current: boolean },
  ): DawgCloneBranch {
    const plain = BRANCH_NAME_PATTERN.test(branch.name);
    return {
      name: shown(branch.name),
      commit: branch.commit,
      commits: branch.commits,
      current: branch.current,
      bringAs: plain ? bringName(record.handle, branch.name, clone) : null,
      why: plain ? null : WORKSPACE.nameNotBrought(record.name),
      brought: plain ? lastBrought(clone, branch.name) : null,
    };
  }

  /** A copy of the dawg's, by its name, with its record and sandbox; refused when it cannot be read. */
  async #copy(dawgId: string, name: string) {
    const { record } = await this.#host.store.get(dawgId);
    const read = await readClones(this.#folder(dawgId));
    if (read.problem !== null) throw refused(read.problem);
    const clone = read.clones.find((one) => one.name === name);
    if (clone === undefined) throw refused(WORKSPACE.noCopy(name));
    const confinement = Confinement.of(record, this.#places());
    const folder = path.join(confinement.home, clone.name);
    if (!(await isFolder(folder))) throw refused(WORKSPACE.copyGone);
    const inside = await this.#sandbox(record, confinement);
    if (inside.sandbox === null) throw refused(inside.problem);
    return { record, clones: read.clones, clone, folder, sandbox: inside.sandbox };
  }

  /** One branch of a copy: its commits and the files it changed since the copy was made. */
  async branch(dawgId: string, name: string, branch: string) {
    const { record, clone, folder, sandbox } = await this.#copy(dawgId, name);
    const hooksPath = await hooksPathOf(clone.source).catch(() => null);
    const state = await readBranch(sandbox, folder, clone.base, branch, hooksPath).catch(rethrown);
    if (state === null) throw refused(WORKSPACE.noBranch(shown(branch)));
    return {
      branch: this.#branchOf(record, clone, {
        name: branch,
        commit: state.commit,
        commits: state.count,
        current: state.current,
      }),
      commits: state.commits,
      changes: state.changes,
      more: state.more,
    };
  }

  /** One file's changes in a commit of a copy: the branch's, as the person was shown it. */
  async diff(
    dawgId: string,
    name: string,
    commit: string,
    file: string,
  ): Promise<{ lines: DawgDiffLine[]; cut: boolean }> {
    const { clone, folder, sandbox } = await this.#copy(dawgId, name);
    return readDiff(sandbox, folder, clone.base, commit, file).catch(rethrown);
  }

  /**
   * Review: whether the dawg may write the repository now, or a folder in it: then its `.git` is
   * not the person's alone (a `commondir`, an alternates file), and nothing is brought into it.
   */
  #mayWrite(record: DawgRecord, repository: string): boolean {
    return Confinement.of(record, this.#places()).folders.some(
      (folder) =>
        folder.broken === null &&
        folder.access === "write" &&
        (within(repository, folder.path) || within(folder.path, repository)),
    );
  }

  // The person's acts ----------------------------------------------------------------------------

  /** The person makes a copy of one of their repositories in the dawg's home. */
  async make(dawgId: string, source: string): Promise<DawgClone> {
    if (!path.isAbsolute(source)) throw refused(WORKSPACE.notAbsolute);
    const real = await realpath(source).catch(() => null);
    if (real === null || !(await isFolder(real))) throw refused(WORKSPACE.notThere(source));
    if (!(await isRepository(real))) throw refused(WORKSPACE.notRepository(source));
    const problem = folderGrantProblem(real, this.#places());
    if (problem !== null) throw refused(problem);
    return this.#inTurn(dawgId, async () => {
      const { record } = await this.#host.store.get(dawgId);
      const read = await readClones(this.#folder(dawgId));
      if (read.problem !== null) throw refused(read.problem);
      if (read.clones.length >= DAWG_WORKSPACE_LIMITS.clones) {
        throw refused(WORKSPACE.tooMany(record.name, DAWG_WORKSPACE_LIMITS.clones));
      }
      const confinement = Confinement.of(record, this.#places());
      const granted = confinement.folders.filter(
        (folder) => folder.broken === null && within(real, folder.path),
      );
      // Writing in it, or in a folder inside it (its .git), would let the dawg change it itself.
      if (this.#mayWrite(record, real)) throw refused(WORKSPACE.canChange(record.name, source));
      const home = confinement.home;
      if (!(await madeFolder(this.#host.ctx.storeRoot, home))) {
        throw refused(WORKSPACE.homeNotItself(record.name));
      }
      const inside = await this.#sandbox(record, confinement);
      if (inside.sandbox === null) throw refused(inside.problem);
      const name = await freeName(home, path.basename(real), read.clones);
      const dest = path.join(home, name);
      let made: { base: string; branch: string | null };
      try {
        made = await makeCopy(inside.sandbox, { source: real, dest });
      } catch (error) {
        await removeCopy(inside.sandbox, dest);
        throw refused(problemOf(error));
      }
      const clone: CloneRecord = {
        name,
        source: real,
        sourceBranch:
          made.branch !== null && BRANCH_NAME_PATTERN.test(made.branch) ? made.branch : null,
        base: made.base,
        madeAt: this.#host.now(),
        brought: [],
      };
      await writeClones(this.#folder(dawgId), [...read.clones, clone]);
      // So it may fetch newer work from it; reading only. The person's act, as making the copy is.
      if (granted.length === 0) {
        await this.#host.chats.grant(dawgId, { kind: "folder", path: real, write: false });
      }
      const after = Confinement.of((await this.#host.store.get(dawgId)).record, this.#places());
      return this.#cloneOf(record, after, inside, clone);
    });
  }

  /**
   * The person brings a branch of a copy into their repository, as `as`, at `commit`: what they
   * were shown, or nothing.
   */
  async bring(dawgId: string, name: string, input: { branch: string; commit: string; as: string }) {
    return this.#inTurn(dawgId, async () => {
      const { record, clones, clone, folder, sandbox } = await this.#copy(dawgId, name);
      if (folderGrantProblem(clone.source, this.#places()) !== null) {
        throw refused(WORKSPACE.repositoryGone(clone.source));
      }
      if (this.#mayWrite(record, clone.source)) {
        throw refused(WORKSPACE.canChangeNow(record.name, clone.source));
      }
      if (!BRANCH_NAME_PATTERN.test(input.branch)) {
        throw refused(WORKSPACE.nameNotBrought(record.name));
      }
      if (bringName(record.handle, input.branch, clone) !== input.as) {
        throw refused(WORKSPACE.lookAgain);
      }
      const { commits } = await bringIn(sandbox, {
        folder,
        repository: clone.source,
        branch: input.branch,
        commit: input.commit,
        as: input.as,
        base: clone.base,
        handle: record.handle,
      }).catch(rethrown);
      const brought = {
        branch: input.branch,
        as: input.as,
        commit: input.commit,
        at: this.#host.now(),
      };
      // Read again: what was brought is kept beside whatever else changed meanwhile.
      const now = await readClones(this.#folder(dawgId));
      const list = now.problem === null ? now.clones : clones;
      await writeClones(
        this.#folder(dawgId),
        list.map((one) => (one.name === clone.name ? withBrought(one, brought) : one)),
      );
      return { ...brought, repository: clone.source, commits };
    });
  }
}

function shown(text: string): string {
  return visibleText(text).slice(0, DAWG_WORKSPACE_LIMITS.text);
}

async function isFolder(folder: string): Promise<boolean> {
  return (await lstat(folder).catch(() => null))?.isDirectory() === true;
}

function problemOf(error: unknown): string {
  if (error instanceof CopyError || error instanceof DawgError) return error.message;
  return WORKSPACE.couldNotRead(error instanceof Error ? visibleText(error.message) : "");
}

function rethrown(error: unknown): never {
  if (error instanceof DawgError) throw error;
  throw refused(problemOf(error));
}

/**
 * A name for a copy's folder in the home: the repository's, in plain characters, with `-2`, `-3`…
 * when it is taken by a file or another copy.
 */
async function freeName(
  home: string,
  wanted: string,
  clones: readonly CloneRecord[],
): Promise<string> {
  const plain = wanted
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 56);
  const first = plain === "" ? "repository" : plain;
  const taken = new Set(clones.map((clone) => clone.name.toLowerCase()));
  for (let n = 1; n <= MAX_NAMES; n += 1) {
    const name = n === 1 ? first : `${first}-${n}`;
    if (taken.has(name.toLowerCase())) continue;
    if ((await lstat(path.join(home, name)).catch(() => null)) === null) return name;
  }
  throw refused(WORKSPACE.noName(first));
}
