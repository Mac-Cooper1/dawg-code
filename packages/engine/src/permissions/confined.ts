/**
 * A dawg's confinement as the permission engine judges it (Phase 6, milestone 3). The state's
 * `confinement` (../contracts/permissions.ts), made by ../dawgs/confinement.ts, says which folders
 * are the dawg's own, which it may read, and which are refused. A coding session has none, and
 * nothing here runs for it.
 *
 * Paths are judged where they really lead and as they are written, both: a link in the home that
 * leads out is outside, and a name that only reaches a refused folder by its spelling is refused.
 * Refused folders are compared as the Mac's disks compare names (case, accents' spelling and
 * ignored characters aside); its own folders are compared exactly, so a spelling that only the
 * disk takes for its home is outside it, and asks.
 */
import path from "node:path";
import type { PermissionConfinement } from "../contracts/permissions.ts";
import { isWithin, type PathResolver } from "./paths.ts";

/**
 * The firmlink through which macOS shows the data volume's folders a second time:
 * `/System/Volumes/Data/Users/ada` is `/Users/ada`.
 */
const DATA_VOLUME = "/system/volumes/data/";

/**
 * A name as the Mac's disks compare it: case, accents' spelling and ignored characters aside, and
 * without the data volume's second spelling.
 */
export function folded(p: string): string {
  const name = p
    .normalize("NFD")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "")
    .toLowerCase();
  return name.startsWith(DATA_VOLUME) ? name.slice(DATA_VOLUME.length - 1) : name;
}

/** `inner` is `outer` or inside it, as the disk compares names. */
export function within(inner: string, outer: string): boolean {
  const a = folded(inner);
  const b = folded(outer).replace(/\/+$/, "");
  return a === b || a.startsWith(`${b}/`);
}

/** A path as the judge resolved it: as written, and where it really leads when that is known. */
interface Candidates {
  lexical: string;
  real: string | null;
  all: string[];
}

export class Confined {
  readonly outsideText: boolean;
  readonly reachesHosts: boolean;
  readonly #own: string[];
  readonly #readable: string[];
  readonly #closed: string[];
  readonly #open: string[];
  readonly #sealed: string[];

  constructor(confinement: PermissionConfinement, resolver: PathResolver) {
    // Each folder as given and where it really leads: the data root may be reached by a link.
    const both = (dirs: readonly string[]) => [
      ...new Set(
        dirs.flatMap((d) => {
          const lexical = path.resolve(d);
          return [lexical, resolver.real(lexical) ?? lexical];
        }),
      ),
    ];
    const real = (dirs: readonly string[]) =>
      dirs.map((d) => resolver.real(path.resolve(d)) ?? path.resolve(d));
    this.#own = real(confinement.own);
    this.#readable = real(confinement.readable);
    this.#closed = both(confinement.closed);
    this.#open = both(confinement.open);
    this.#sealed = both(confinement.sealed ?? []);
    this.outsideText = confinement.outsideText;
    this.reachesHosts = confinement.reachesHosts;
  }

  /** Its own folders, really: the file tools change files there as in its memory. */
  get own(): readonly string[] {
    return this.#own;
  }

  /**
   * The path, as written or where it leads, that is in a refused folder; null when none is. A path
   * whose real location cannot be told is judged as written.
   */
  refused(c: Candidates): string | null {
    for (const p of c.all) {
      if (!this.#closed.some((root) => within(p, root))) continue;
      if (this.#open.some((root) => within(p, root))) continue;
      return p;
    }
    return null;
  }

  /**
   * The path, as written or where it leads, that is in a folder of its own it may only read (its
   * work log, which dawg-code keeps); null when none is.
   */
  sealed(c: Candidates): string | null {
    return c.all.find((p) => this.#sealed.some((root) => within(p, root))) ?? null;
  }

  /** Whether a path really leads into a folder it reads without asking (its own ones aside). */
  readable(c: Candidates): boolean {
    const { real } = c;
    if (real === null) return false;
    return [...this.#own, ...this.#readable].some((root) => isWithin(real, root));
  }
}
