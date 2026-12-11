/**
 * The trust store: the person's consent for the code a setup supplies, and their on/off switch
 * for single hooks, kept in the engine's data root (`<storeRoot>/trust.json`), never in a
 * `.claude` folder or a file a project commits.
 *
 *   {
 *     "version": 1,
 *     "user":     { "approved": ["sha256:…"], "off": ["sha256:…"] },
 *     "projects": { "/abs/project": { "approved": [...], "off": [...], "keepUnseen": [...] } }
 *   }
 *
 * `keepUnseen` (round 6 review) lists the approved language servers whose program is outside the
 * project. Approving replaces a project's list with what it defines now, except these: another
 * environment (the terminal's PATH, the Finder's) finds another program for the same server and
 * cannot see this one, so its approval keeps this one rather than making the two take turns.
 *
 * Consent is per definition (definitions.ts): Claude Code's user hooks are approved once for
 * every project, a project's hooks and MCP servers for that project. A setup counts as approved
 * when every definition in it is; removing one changes nothing, adding or changing one asks again.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CodeApproval, CompatSource } from "@dawg/protocol";
import {
  approvalHash,
  collectDefinitions,
  needsConsent,
  readDefinitionsIn,
  type TrustDefinition,
} from "./definitions.ts";
import type { CodeTrust, HookSwitches } from "./index.ts";

export const TRUST_FILE = "trust.json";

interface Scope {
  approved: string[];
  off: string[];
  /** Of `approved`, those kept when an approval does not see them (see above). */
  keepUnseen?: string[];
}

interface TrustFile {
  version: 1;
  user: Scope;
  projects: Record<string, Scope>;
}

export interface TrustStoreOptions {
  /** The engine's data root (`~/.dawg`), absolute. */
  storeRoot: string;
  /** The person's home, absolute: `~/.claude/settings.json` and `~/.dawg/settings.json`. */
  homeDir: string;
}

export class TrustError extends Error {
  override name = "TrustError";
}

function emptyScope(): Scope {
  return { approved: [], off: [] };
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function readScope(value: unknown): Scope {
  if (value === null || typeof value !== "object") return emptyScope();
  const v = value as Record<string, unknown>;
  const keepUnseen = strings(v.keepUnseen);
  return {
    approved: strings(v.approved),
    off: strings(v.off),
    ...(keepUnseen.length === 0 ? {} : { keepUnseen }),
  };
}

/** A store that keeps its file in `storeRoot`. Writes are atomic and made one at a time. */
export class TrustStore implements CodeTrust {
  readonly file: string;
  readonly #homeDir: string;
  /** Read-modify-write steps run one after another, so two decisions never lose one. */
  #queue: Promise<unknown> = Promise.resolve();

  readonly switches: HookSwitches;
  /**
   * Round 7: approvals for this process only (`dawg acp --approve-project-code`), never written:
   * definition hashes, the person's own and each project's.
   */
  readonly #forNow = { user: new Set<string>(), projects: new Map<string, Set<string>>() };

  constructor(options: TrustStoreOptions) {
    this.file = path.join(path.resolve(options.storeRoot), TRUST_FILE);
    this.#homeDir = path.resolve(options.homeDir);
    this.switches = {
      off: async (projectDir) => {
        const data = await this.#read();
        const project = projectDir === null ? null : data.projects[path.resolve(projectDir)];
        return new Set([...data.user.off, ...(project?.off ?? [])]);
      },
      set: async ({ projectDir, id, scope, enabled }) => {
        await this.#update((data) => {
          const target =
            scope === "user" || projectDir === null ? data.user : projectScope(data, projectDir);
          const off = new Set(target.off);
          if (enabled) off.delete(id);
          else off.add(id);
          target.off = [...off].sort();
        });
      },
    };
  }

  async approval(projectDir: string | null): Promise<CodeApproval | null> {
    const dir = projectDir === null ? null : path.resolve(projectDir);
    const definitions = await collectDefinitions({ projectDir: dir, homeDir: this.#homeDir });
    if (definitions.length === 0) return null;
    const data = await this.#view();
    const approvedSet = approvedFor(data, dir);
    const items = definitions.map((d) => ({
      ...d.item,
      status: approvedSet(d) ? ("loaded" as const) : ("needs-approval" as const),
    }));
    return {
      hash: approvalHash(definitions),
      approved: definitions.every(approvedSet),
      items,
    };
  }

  async decide(projectDir: string, hash: string, approved: boolean): Promise<boolean> {
    const dir = path.resolve(projectDir);
    const definitions = await collectDefinitions({ projectDir: dir, homeDir: this.#homeDir });
    if (definitions.length === 0) {
      throw new TrustError("Nothing in this project needs approval any more.");
    }
    if (approvalHash(definitions) !== hash) {
      throw new TrustError(
        "The project's hooks or MCP servers changed since they were shown, so nothing was approved. Review them again.",
      );
    }
    await this.#update((data) => {
      const project = projectScope(data, dir);
      for (const [scope, defs] of [
        [data.user, definitions.filter((d) => d.scope === "user")],
        [project, definitions.filter((d) => d.scope === "project")],
      ] as const) {
        const set = new Set(scope.approved);
        const keep = new Set(scope.keepUnseen ?? []);
        for (const d of defs) {
          if (approved) set.add(d.hash);
          else {
            set.delete(d.hash);
            keep.delete(d.hash);
          }
        }
        scope.approved = [...set].sort();
        setKeepUnseen(scope, keep);
      }
      // The project's list holds only what it defines now: an old definition is not approved
      // again by reverting to it unseen. Except (round 6 review) a language server's program
      // outside the project that this environment cannot see: another PATH found another one.
      if (approved) {
        const now = definitions.filter((d) => d.scope === "project");
        const current = new Set(now.map((d) => d.hash));
        const keepable = new Set(project.keepUnseen ?? []);
        const kept = project.approved.filter((h) => keepable.has(h) && !current.has(h));
        project.approved = [...current, ...kept].sort();
        setKeepUnseen(
          project,
          new Set([...kept, ...now.filter((d) => d.keepUnseen === true).map((d) => d.hash)]),
        );
      }
    });
    return approved;
  }

  async allows(source: CompatSource, projectDir: string | null): Promise<boolean> {
    if (!needsConsent(source)) return true;
    const [inFile, data] = await Promise.all([readDefinitionsIn(source), this.#view()]);
    // A file that is there but cannot be read as its loader reads it is refused: consent never
    // covers what it could not see (fails closed).
    if (!inFile.readable) return false;
    const scope = scopeFor(data, source, projectDir);
    if (scope === null) return inFile.hashes.size === 0;
    const approved = new Set(scope.approved);
    for (const hash of inFile.hashes) if (!approved.has(hash)) return false;
    return true;
  }

  async allowsDefinition(
    source: CompatSource,
    id: string,
    projectDir: string | null,
  ): Promise<boolean> {
    if (!needsConsent(source)) return true;
    const scope = scopeFor(await this.#view(), source, projectDir);
    return scope?.approved.includes(id) === true;
  }

  /**
   * Round 8: records consent for one definition the person made themselves (a workflow they saved
   * into the project), in the scope its file belongs to. Written, as `decide` writes.
   */
  async approveDefinition(
    source: CompatSource,
    id: string,
    projectDir: string | null,
  ): Promise<void> {
    if (!needsConsent(source)) return;
    if (source.scope !== "user" && projectDir === null) return;
    await this.#update((data) => {
      const scope =
        source.scope === "user" ? data.user : projectScope(data, path.resolve(projectDir ?? ""));
      scope.approved = [...new Set([...scope.approved, id])].sort();
    });
  }

  /**
   * Round 7: approves what the project defines now (the hash the person was shown, as `decide`
   * checks it) for as long as this process runs, without writing anything: the next run asks
   * again. For `dawg acp --approve-project-code`, where an editor picks the folders.
   */
  async approveForNow(projectDir: string, hash: string): Promise<void> {
    const dir = path.resolve(projectDir);
    const definitions = await collectDefinitions({ projectDir: dir, homeDir: this.#homeDir });
    if (definitions.length === 0) {
      throw new TrustError("Nothing in this project needs approval any more.");
    }
    if (approvalHash(definitions) !== hash) {
      throw new TrustError(
        "The project's hooks or MCP servers changed since they were shown, so nothing was approved. Review them again.",
      );
    }
    for (const d of definitions) {
      if (d.scope === "user") {
        this.#forNow.user.add(d.hash);
        continue;
      }
      const hashes = this.#forNow.projects.get(dir) ?? new Set<string>();
      hashes.add(d.hash);
      this.#forNow.projects.set(dir, hashes);
    }
  }

  /** The stored consent with this process's own approvals added; never written back. */
  async #view(): Promise<TrustFile> {
    const data = await this.#read();
    if (this.#forNow.user.size === 0 && this.#forNow.projects.size === 0) return data;
    data.user.approved = [...new Set([...data.user.approved, ...this.#forNow.user])];
    for (const [dir, hashes] of this.#forNow.projects) {
      const scope = projectScope(data, dir);
      scope.approved = [...new Set([...scope.approved, ...hashes])];
    }
    return data;
  }

  async #read(): Promise<TrustFile> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.file, "utf8"));
    } catch {
      // Missing, or damaged: nothing is approved, which is the safe reading.
      return { version: 1, user: emptyScope(), projects: {} };
    }
    const value = (raw ?? {}) as Record<string, unknown>;
    const projects: Record<string, Scope> = {};
    if (value.projects !== null && typeof value.projects === "object") {
      for (const [dir, scope] of Object.entries(value.projects as Record<string, unknown>)) {
        projects[dir] = readScope(scope);
      }
    }
    return { version: 1, user: readScope(value.user), projects };
  }

  #update(change: (data: TrustFile) => void): Promise<void> {
    const step = this.#queue.then(async () => {
      const data = await this.#read();
      change(data);
      for (const [dir, scope] of Object.entries(data.projects)) {
        if (scope.approved.length === 0 && scope.off.length === 0) delete data.projects[dir];
      }
      await mkdir(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temp, this.file);
    });
    this.#queue = step.catch(() => {});
    return step;
  }
}

/** Where a file's consent is kept: the person's for their own files, else the project's. */
function scopeFor(data: TrustFile, source: CompatSource, projectDir: string | null): Scope | null {
  if (source.scope === "user") return data.user;
  return projectDir === null ? null : (data.projects[path.resolve(projectDir)] ?? null);
}

function setKeepUnseen(scope: Scope, keep: ReadonlySet<string>): void {
  if (keep.size === 0) delete scope.keepUnseen;
  else scope.keepUnseen = [...keep].sort();
}

function projectScope(data: TrustFile, projectDir: string): Scope {
  const dir = path.resolve(projectDir);
  data.projects[dir] ??= emptyScope();
  return data.projects[dir];
}

/** Whether one definition has consent, for a setup in `projectDir`. */
function approvedFor(data: TrustFile, projectDir: string | null) {
  const user = new Set(data.user.approved);
  const project = new Set(projectDir === null ? [] : (data.projects[projectDir]?.approved ?? []));
  return (d: TrustDefinition) => (d.scope === "user" ? user : project).has(d.hash);
}

/** The trust store an engine uses for real: consent in `<storeRoot>/trust.json`. */
export function createTrustStore(options: TrustStoreOptions): TrustStore {
  return new TrustStore(options);
}
