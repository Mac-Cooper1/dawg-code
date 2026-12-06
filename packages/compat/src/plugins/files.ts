/**
 * A hash of every file in a plugin's folder, for consent. A hook or a server is usually one line
 * that runs a script the plugin ships ("${CLAUDE_PLUGIN_ROOT}/scripts/check.sh"), so approving the
 * line alone would let an update change what runs without asking again. Consent therefore covers
 * the plugin's files too: any change to any of them (bytes, names, permissions, links) asks again.
 *
 * - Links are recorded as links (where they point, as written), never followed: the walk stays in
 *   the folder, and a link that leads outside it is listed so people can be told.
 * - Reading every byte each time a session starts would be slow for large plugins, so each
 *   file's hash is kept, keyed by its path and everything `lstat` says changes with its contents:
 *   device, inode, size, and the modification and change times in nanoseconds. The change time
 *   cannot be set back by ordinary programs, so an edit is always seen, even one that restores
 *   the modification time.
 */
import { createHash } from "node:crypto";
import { type BigIntStats, createReadStream } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { compareCodeUnits, isWithin } from "../internal/paths.ts";

export interface PluginFiles {
  /** "sha256:…" over every entry under the folder. */
  hash: string;
  /** Links whose target is outside the folder (relative to it), sorted. */
  linksOutside: string[];
}

interface Cached {
  key: string;
  digest: string;
}

/** Each file's hash, by absolute path. Cleared when it grows past this many entries. */
const MAX_CACHED = 50_000;
const cache = new Map<string, Cached>();

function statKey(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(":");
}

async function digestFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

/** One file's content hash, from the cache while its stat is unchanged. */
async function fileDigest(file: string, info: BigIntStats): Promise<string> {
  const key = statKey(info);
  const kept = cache.get(file);
  if (kept !== undefined && kept.key === key) return kept.digest;
  const digest = await digestFile(file);
  // Kept only when the file did not change while it was read.
  const after = await lstat(file, { bigint: true }).catch(() => null);
  if (after !== null && statKey(after) === key) {
    if (cache.size >= MAX_CACHED) cache.clear();
    cache.set(file, { key, digest });
  }
  return digest;
}

function errorCode(error: unknown): string {
  return error !== null && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : "error";
}

/** Hashes every entry under `root` (names, permissions, bytes, links as links). Never throws. */
export async function pluginFiles(root: string): Promise<PluginFiles> {
  const base = path.resolve(root);
  const hash = createHash("sha256");
  const linksOutside: string[] = [];
  const realRoot = await realpath(base).catch(() => base);

  const walk = async (dir: string, rel: string): Promise<void> => {
    let names: string[];
    try {
      names = (await readdir(dir)).sort(compareCodeUnits);
    } catch (error) {
      hash.update(`unreadable ${rel} ${errorCode(error)}\n`);
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const entry = rel === "" ? name : `${rel}/${name}`;
      let info: BigIntStats;
      try {
        info = await lstat(full, { bigint: true });
      } catch (error) {
        hash.update(`unreadable ${entry} ${errorCode(error)}\n`);
        continue;
      }
      const mode = (Number(info.mode) & 0o7777).toString(8);
      if (info.isSymbolicLink()) {
        const target = await readlink(full).catch(() => "");
        hash.update(`link ${entry} ${target}\n`);
        const real = await realpath(full).catch(() => null);
        if (real === null || !isWithin(real, realRoot)) linksOutside.push(entry);
      } else if (info.isDirectory()) {
        hash.update(`dir ${entry} ${mode}\n`);
        await walk(full, entry);
      } else if (info.isFile()) {
        try {
          const digest = await fileDigest(full, info);
          hash.update(`file ${entry} ${mode} ${info.size} ${digest}\n`);
        } catch (error) {
          hash.update(`unreadable ${entry} ${errorCode(error)}\n`);
        }
      } else {
        hash.update(`other ${entry} ${mode}\n`);
      }
    }
  };
  await walk(base, "");
  return {
    hash: `sha256:${hash.digest("hex")}`,
    linksOutside: linksOutside.sort(compareCodeUnits),
  };
}
