/**
 * Semantic version ordering for updates (semver.org, section 11), so a prerelease comes before
 * its release (`1.3.0-beta.2` < `1.3.0`) and `beta.10` comes after `beta.9`. Only release
 * versions as `RELEASE_VERSION` describes them are read; anything else is not a version and is
 * never offered. Used by main's updater and by the release workflow's feed builder.
 */
import { RELEASE_VERSION } from "../../shared/updates.ts";

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  /** The prerelease's dot-separated parts, numbers as numbers; empty for a release. */
  prerelease: (string | number)[];
}

/** The parts of a release version, or null for anything else. */
export function parseVersion(version: string): ParsedVersion | null {
  const match = RELEASE_VERSION.exec(version);
  if (match === null) return null;
  const [, major, minor, patch, pre] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease:
      pre === undefined
        ? []
        : pre.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
  };
}

/** True for a version with a prerelease part (`1.2.0-beta.1`): one only the beta channel sees. */
export function isPrerelease(version: string): boolean {
  const parsed = parseVersion(version);
  return parsed !== null && parsed.prerelease.length > 0;
}

function compareParts(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") return Math.sign(a - b);
  // Numeric identifiers come before alphanumeric ones.
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Negative when `a` comes before `b`, positive after, 0 when they are the same version. Throws for
 * something that is not a release version: callers check first.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === null || right === null) {
    throw new Error(`Not a release version: ${left === null ? a : b}`);
  }
  for (const key of ["major", "minor", "patch"] as const) {
    const difference = Math.sign(left[key] - right[key]);
    if (difference !== 0) return difference;
  }
  // A version without a prerelease comes after every prerelease of it.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return Math.sign(right.prerelease.length - left.prerelease.length);
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const x = left.prerelease[index];
    const y = right.prerelease[index];
    // A longer set of parts comes after a shorter one it starts with.
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const difference = compareParts(x, y);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** True when `candidate` is a release version strictly newer than `current`. */
export function isNewer(candidate: string, current: string): boolean {
  if (parseVersion(candidate) === null || parseVersion(current) === null) return false;
  return compareVersions(candidate, current) > 0;
}
