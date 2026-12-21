/**
 * Which repository a copy in a dawg's home is of (Phase 6, milestone 18), for a trigger on a pull
 * request's checks. The copy's `.git/config` is read as a file: bounded, no link followed, no git
 * run there. Whatever it says is the dawg's to write, so it decides nothing by itself: the host, the
 * owner and the name it gives are on the card, and only those, once the person said yes, are read.
 *
 * A copy made from a repository on this Mac has that repository's folder as its remote. When the dawg
 * may read that folder, its own remote is taken, one step and no further. Nothing is taken from a
 * configuration the dawg's Read tool would be refused (a deny rule), the copy's own or that one's.
 */
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Repository } from "@dawg/protocol";
import { isWithin } from "../permissions/paths.ts";
import { parseRemoteUrl } from "../pull-request/git.ts";
import { readSmallFile, utf8 } from "./files.ts";
import { realOrNull, type TriggerPlace } from "./trigger-place.ts";
import { TRIGGERS } from "./words.ts";

const MAX_CONFIG_BYTES = 256 * 1024;

/**
 * The addresses of the remotes in a git configuration, by name. The plain form git itself writes:
 * a `[remote "name"]` heading, then `url = address`. Includes and rewrites are not followed.
 */
export function remotesIn(config: string): Map<string, string> {
  const remotes = new Map<string, string>();
  let remote: string | null = null;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    const heading = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (heading !== null) {
      const name = heading[2]?.replace(/\\(.)/g, "$1");
      remote = heading[1]?.toLowerCase() === "remote" && name !== undefined ? name : null;
      continue;
    }
    if (remote === null || remotes.has(remote)) continue;
    const url = /^url\s*=\s*(.*)$/i.exec(line)?.[1];
    if (url === undefined) continue;
    const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(url);
    const value = quoted?.[1]?.replace(/\\(.)/g, "$1") ?? url.replace(/\s+[#;].*$/, "");
    if (value.trim() !== "") remotes.set(remote, value.trim());
  }
  return remotes;
}

/** A repository's `origin`, or its only remote; null when the dawg may not read what says so. */
async function remoteAt(folder: string, place: TriggerPlace): Promise<string | null> {
  for (const config of [path.join(folder, ".git", "config"), path.join(folder, "config")]) {
    if (realOrNull(config) !== config) continue;
    // Never the next one instead: the repository is closed to it.
    if (place.hides(config)) return null;
    const read = await readSmallFile(config, MAX_CONFIG_BYTES);
    const text = read.kind === "ok" ? utf8(read.bytes) : null;
    if (text === null) continue;
    const remotes = remotesIn(text);
    const only = remotes.size === 1 ? [...remotes.values()][0] : undefined;
    return remotes.get("origin") ?? only ?? "";
  }
  return null;
}

/** A remote that is a folder of this Mac, or null. */
function localFolder(remote: string): string | null {
  if (path.isAbsolute(remote)) return remote;
  if (!/^file:\/\//i.test(remote)) return null;
  try {
    return fileURLToPath(remote);
  } catch {
    return null;
  }
}

/**
 * Whether a host is this Mac, another by its address, or one only this network knows. Programs take
 * an address in more forms than the plain one: `127.1`, `2130706433` and `0x7f.1` are all this Mac.
 * None of them is a name: a name's last part is never a number (the URL standard reads it as an
 * address then too).
 */
export function isNoSite(host: string): boolean {
  const name = host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  return (
    isIP(name) !== 0 || /(^|\.)(\d+|0x[^.]*)$/.test(name) || /(^|\.)(localhost|local)$/.test(name)
  );
}

/** The repository the copy in `given`, a folder in the dawg's home, is of; or why none is found. */
export async function repositoryOf(
  place: TriggerPlace,
  given: string,
): Promise<Repository | { refused: string }> {
  const home = realOrNull(place.confinement.home);
  const named = path.resolve(place.confinement.home, given.trim());
  const folder = realOrNull(named);
  if (home === null || folder === null || !isWithin(folder, home)) {
    return { refused: TRIGGERS.noRepository(given) };
  }
  let remote = await remoteAt(folder, place);
  if (remote === null) return { refused: TRIGGERS.noRepository(given) };
  const from = localFolder(remote);
  if (from !== null) {
    const real = realOrNull(from);
    const readable =
      real !== null && place.confinement.readFolders.some((granted) => isWithin(real, granted));
    remote = readable ? ((await remoteAt(real as string, place)) ?? "") : "";
  }
  const repository = parseRemoteUrl(remote);
  // gh and glab run outside the sandbox: a file a dawg may write never points them at this Mac or an
  // address, as a page it fetches may not either.
  if (repository === null || isNoSite(repository.host)) {
    return { refused: TRIGGERS.noRemote(given) };
  }
  return repository;
}
