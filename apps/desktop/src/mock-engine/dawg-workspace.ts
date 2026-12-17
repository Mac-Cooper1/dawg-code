/**
 * A dawg's workspace in the mock engine (Phase 6, milestone 17): `dawg.workspace` and
 * `dawg.clone.make`, `.branch`, `.diff` and `.bring`, from memory. There is no disk and no git
 * here: a home holds what is listed, a copy made here has the branch it was copied on and nothing
 * more, and the team's Rex has a copy of Tally with two branches of work on it, as the approved
 * design shows. Bringing a branch in is said, and kept, and refused where the engine refuses.
 *
 * No Node APIs (the mock runs in a browser tab too).
 */
import {
  BRANCH_NAME_PATTERN,
  type DawgBrought,
  type DawgChange,
  type DawgClone,
  type DawgCloneBranch,
  type DawgCommit,
  type DawgDiffLine,
  type DawgGrants,
  type DawgHomeFile,
  type DawgLeftOut,
  type DawgWorkspace,
  ErrorCodes,
  type MethodResult,
  type ParsedParams,
  RpcError,
} from "@dawg/protocol";

export interface MockWorkspaceHost {
  now(): number;
  homeDir: string;
  /** The dawg's handle and name; throws as `dawg.get` does for one that is not there. */
  dawg(dawgId: string): { handle: string; name: string };
  grants(dawgId: string): DawgGrants;
  /** Grants a folder for reading, as making a copy does. */
  grantToRead(dawgId: string, folder: string): void;
}

interface MockBranch {
  name: string;
  commits: DawgCommit[];
  changes: DawgChange[];
  more: number;
  diffs: Readonly<Record<string, DawgDiffLine[]>>;
}

interface MockClone {
  name: string;
  source: string;
  sourceBranch: string | null;
  base: string;
  madeAt: number;
  current: string;
  branches: MockBranch[];
  leftOut: DawgLeftOut[];
  brought: DawgBrought[];
}

interface MockHome {
  files: DawgHomeFile[];
  clones: MockClone[];
}

const GB = 1024 ** 3;
const KB = 1024;
const LIMIT = 10 * GB;

function refuse(message: string): never {
  throw new RpcError(ErrorCodes.InvalidParams, message);
}

/** A commit's id made from a number, as git's are written. */
function commitId(n: number): string {
  return n.toString(16).padStart(40, "0");
}

const DAY = 24 * 60 * 60_000;

/** Tally's copy as Rex has it in the approved design: two branches of work, and main. */
function tallyCopy(homeDir: string, now: number): MockClone {
  const csv: DawgDiffLine[] = [
    { kind: "hunk", text: "@@ -12,4 +12,7 @@ def read_date(text, order=None):" },
    { kind: "removed", text: '    return datetime.strptime(text, "%m/%d/%Y").date()' },
    { kind: "added", text: "    if order is None:" },
    { kind: "added", text: "        order = guess_order(text)" },
    { kind: "added", text: '    fmt = "%d/%m/%Y" if order == "day" else "%m/%d/%Y"' },
    { kind: "added", text: "    return datetime.strptime(text, fmt).date()" },
  ];
  return {
    name: "tally",
    source: `${homeDir}/code/tally`,
    sourceBranch: "main",
    base: commitId(1),
    madeAt: now - 3 * DAY,
    current: "csv-date-order",
    branches: [
      {
        name: "csv-date-order",
        commits: [
          { commit: commitId(3), subject: "Add a test from a file made by 0.8", at: now - 3 * DAY },
          {
            commit: commitId(2),
            subject: "Read day-first dates, and ask when a file could be either",
            at: now - 3 * DAY,
          },
        ],
        changes: [
          { path: "src/tally/import/csv.py", status: "changed", added: 18, removed: 6, code: null },
          { path: "tests/test_csv_dates.py", status: "added", added: 41, removed: 0, code: null },
          {
            path: "tests/data/made-by-0.8.csv",
            status: "added",
            added: 12,
            removed: 0,
            code: null,
          },
        ],
        more: 0,
        diffs: { "src/tally/import/csv.py": csv },
      },
      {
        name: "csv-test-files",
        commits: [
          { commit: commitId(4), subject: "Change nine test files to day-first dates", at: now },
        ],
        changes: [
          {
            path: "tests/data/receipts-day-first.csv",
            status: "changed",
            added: 12,
            removed: 12,
            code: null,
          },
          {
            path: "tests/data/split-even.csv",
            status: "changed",
            added: 8,
            removed: 8,
            code: null,
          },
          { path: "tests/data/refunds.csv", status: "changed", added: 6, removed: 6, code: null },
          // A commit can change what runs code though the copy's files leave it out.
          {
            path: ".vscode/settings.json",
            status: "changed",
            added: 1,
            removed: 1,
            code: "editor",
          },
        ],
        more: 6,
        diffs: {},
      },
      { name: "main", commits: [], changes: [], more: 0, diffs: {} },
    ],
    leftOut: [
      { path: ".dawg/settings.json", kind: "settings" },
      { path: ".mcp.json", kind: "mcp" },
    ],
    brought: [],
  };
}

export class MockDawgWorkspace {
  readonly #host: MockWorkspaceHost;
  readonly #homes = new Map<string, MockHome>();
  #made = 10;

  constructor(host: MockWorkspaceHost) {
    this.#host = host;
  }

  /** The team's homes from the start (dawg-team.ts): Rex has its copy of Tally. */
  seedTeam(): void {
    this.#homes.set("d-rex00000", {
      files: [
        { name: "tally", kind: "folder", bytes: Math.round(2.3 * GB) },
        { name: "checks", kind: "folder", bytes: 16 * KB },
        { name: "notes", kind: "folder", bytes: 48 * KB },
        { name: "check-links.py", kind: "file", bytes: 3 * KB },
        { name: "docs-links-14-dec.md", kind: "file", bytes: KB },
      ],
      clones: [tallyCopy(this.#host.homeDir, this.#host.now())],
    });
  }

  forget(dawgId: string): void {
    this.#homes.delete(dawgId);
  }

  #home(dawgId: string): MockHome {
    this.#host.dawg(dawgId);
    let home = this.#homes.get(dawgId);
    if (home === undefined) {
      home = { files: [], clones: [] };
      this.#homes.set(dawgId, home);
    }
    return home;
  }

  #clone(dawgId: string, name: string): MockClone {
    const clone = this.#home(dawgId).clones.find((one) => one.name === name);
    if (clone === undefined) refuse(`There is no copy named ${name}.`);
    return clone;
  }

  #bringAs(handle: string, clone: MockClone, branch: string): string {
    const used = new Set(clone.brought.map((b) => b.as));
    const first = `dawg/${handle}/${branch}`;
    let name = first;
    for (let n = 2; used.has(name); n += 1) name = `${first}-${n}`;
    return name;
  }

  #branchOf(dawgId: string, clone: MockClone, branch: MockBranch): DawgCloneBranch {
    const { handle } = this.#host.dawg(dawgId);
    const last = [...clone.brought].reverse().find((b) => b.branch === branch.name) ?? null;
    return {
      name: branch.name,
      commit: branch.commits[0]?.commit ?? clone.base,
      commits: branch.commits.length,
      current: branch.name === clone.current,
      bringAs: this.#bringAs(handle, clone, branch.name),
      why: null,
      brought: last,
    };
  }

  #cloneOf(dawgId: string, clone: MockClone): DawgClone {
    return {
      name: clone.name,
      folder: `${this.#host.homeDir}/.dawg/dawgs/${dawgId}/home/${clone.name}`,
      source: clone.source,
      sourceBranch: clone.sourceBranch,
      base: clone.base,
      madeAt: clone.madeAt,
      problem: null,
      current: clone.current,
      branches: clone.branches.map((branch) => this.#branchOf(dawgId, clone, branch)),
      uncommitted: 0,
      leftOut: clone.leftOut.map((left) => ({ ...left })),
      leftOutMore: 0,
    };
  }

  view({ dawgId }: ParsedParams<"dawg.workspace">): MethodResult<"dawg.workspace"> {
    const home = this.#home(dawgId);
    const bytes = home.files.reduce((sum, file) => sum + file.bytes, 0);
    return {
      home: `${this.#host.homeDir}/.dawg/dawgs/${dawgId}/home`,
      disk: { bytes, limit: LIMIT, complete: true, measuredAt: this.#host.now() },
      files: home.files.map((file) => ({ ...file })),
      more: 0,
      folders: this.#host.grants(dawgId).folders,
      clones: home.clones.map((clone) => this.#cloneOf(dawgId, clone)),
      clonesProblem: null,
    };
  }

  make({ dawgId, source }: ParsedParams<"dawg.clone.make">): MethodResult<"dawg.clone.make"> {
    const home = this.#home(dawgId);
    const { name: dawgName } = this.#host.dawg(dawgId);
    if (!source.startsWith("/")) refuse("Name the repository by its whole path.");
    const granted = this.#host.grants(dawgId).folders;
    if (granted.some((folder) => folder.path === source && folder.access === "write")) {
      refuse(
        `${dawgName} may change ${source} already: you gave it that in About. A copy is made of a repository it may only read, so take back “Can change” there first.`,
      );
    }
    if (home.clones.length >= 8) {
      refuse(
        `${dawgName} has 8 copies already, the most it keeps. Delete one from its home first.`,
      );
    }
    const wanted = (source.split("/").filter(Boolean).at(-1) ?? "repository").replace(
      /[^A-Za-z0-9._-]/g,
      "-",
    );
    let name = wanted;
    for (let n = 2; home.clones.some((c) => c.name === name); n += 1) name = `${wanted}-${n}`;
    this.#made += 1;
    const clone: MockClone = {
      name,
      source,
      sourceBranch: "main",
      base: commitId(this.#made),
      madeAt: this.#host.now(),
      current: "main",
      branches: [{ name: "main", commits: [], changes: [], more: 0, diffs: {} }],
      leftOut: [],
      brought: [],
    };
    home.clones.push(clone);
    home.files.push({ name, kind: "folder", bytes: 24 * 1024 * 1024 });
    if (!granted.some((folder) => folder.path === source)) {
      this.#host.grantToRead(dawgId, source);
    }
    return { clone: this.#cloneOf(dawgId, clone) };
  }

  branch({ dawgId, clone, branch }: ParsedParams<"dawg.clone.branch">) {
    const copy = this.#clone(dawgId, clone);
    const found = copy.branches.find((one) => one.name === branch);
    if (found === undefined) refuse(`The copy has no branch named ${branch}.`);
    return {
      branch: this.#branchOf(dawgId, copy, found),
      commits: found.commits,
      changes: found.changes,
      more: found.more,
    };
  }

  diff({ dawgId, clone, commit, path }: ParsedParams<"dawg.clone.diff">) {
    const copy = this.#clone(dawgId, clone);
    const found = copy.branches.find((one) => (one.commits[0]?.commit ?? copy.base) === commit);
    if (found === undefined) refuse("The copy has no such commit.");
    const lines = found.diffs[path] ?? [
      { kind: "note" as const, text: "No changes to show in this file." },
    ];
    return { lines, cut: false };
  }

  bring({ dawgId, clone, branch, commit, as }: ParsedParams<"dawg.clone.bring">) {
    const copy = this.#clone(dawgId, clone);
    const { handle, name } = this.#host.dawg(dawgId);
    const found = copy.branches.find((one) => one.name === branch);
    if (found === undefined) refuse(`The copy has no branch named ${branch}.`);
    if (!BRANCH_NAME_PATTERN.test(branch)) {
      refuse(`Its name has characters dawg-code does not bring in. Ask ${name} for another.`);
    }
    if (this.#bringAs(handle, copy, branch) !== as) {
      refuse(
        "The name it would arrive as changed since you looked. Look at the branch again. Nothing was changed.",
      );
    }
    if ((found.commits[0]?.commit ?? copy.base) !== commit) {
      refuse(
        `${branch} changed since you looked at it. Look at it again before you bring it in. Nothing was changed.`,
      );
    }
    const brought: DawgBrought = { branch, as, commit, at: this.#host.now() };
    copy.brought.push(brought);
    return { brought: { ...brought, repository: copy.source, commits: found.commits.length } };
  }
}
