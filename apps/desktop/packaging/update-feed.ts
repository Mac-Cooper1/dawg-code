/**
 * The update feeds (Phase 5, "Auto-update"), built from the repository's releases by the
 * `update-feeds` workflow whenever a release is published, unpublished or deleted:
 *
 *   node packaging/update-feed.ts --releases releases.json --out dir
 *
 * `releases.json` is the GitHub API's list of releases (`gh api --paginate --slurp
 * repos/OWNER/REPO/releases`). Into `dir` it writes:
 *
 * - `feeds/<channel>-<arch>.json`: the four channel feeds main reads (shared/updates.ts,
 *   `ChannelFeed`), each naming the newest published release that channel offers that Mac;
 * - `releases/<tag>/update-<arch>.json`: for each release a feed names, its update file in
 *   Squirrel.Mac's default format, pointing at electron-builder's zip for that architecture.
 *
 * The rules:
 * - drafts never count, and neither does a release with no publication date;
 * - only `v<version>` tags count (the `update-feeds` release itself has none);
 * - a version with a prerelease part (`v1.2.0-beta.1`), or a release GitHub marks as a
 *   prerelease, is beta; stable sees neither, beta sees both and takes the newest by semantic
 *   version order;
 * - a release counts for an architecture only when its zip for that architecture
 *   (`artifactFileName`) is among its uploaded assets, so a feed never names a missing file.
 *
 * The workflow uploads every release file before any channel feed, so a feed never points at a
 * release whose update file is not there yet.
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ARTIFACT_NAME, PRODUCT_NAME } from "../electron-builder.config.ts";
import { compareVersions, isPrerelease } from "../src/main/updates/version.ts";
import {
  CHANNEL_FEED_SCHEMA,
  type ChannelFeed,
  ChannelFeedSchema,
  channelFeedName,
  RELEASE_DOWNLOADS_URL,
  RELEASE_VERSION,
  type ReleaseUpdate,
  ReleaseUpdateSchema,
  releaseUpdateName,
  type UpdateArch,
  type UpdateChannel,
} from "../src/shared/updates.ts";

export const ARCHES: readonly UpdateArch[] = ["arm64", "x64"];
export const CHANNELS: readonly UpdateChannel[] = ["stable", "beta"];

/**
 * The name electron-builder gives a release file (its `artifactName`,
 * `dawg-code-${version}-${arch}.${ext}`): `dawg-code-1.2.0-arm64.zip`. The release workflow
 * checks for these names too, and then drops the version from the two disk images'
 * (release-files.ts); update-feed.test.ts checks the config still matches.
 */
export function artifactFileName(version: string, arch: UpdateArch, ext: "zip" | "dmg"): string {
  return `${ARTIFACT_NAME}-${version}-${arch}.${ext}`;
}

/** The parts of a GitHub release the feeds read; everything else is ignored. */
const ReleaseSchema = z.object({
  tag_name: z.string().max(200),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.string().max(64).nullable(),
  assets: z
    .array(
      z.object({
        name: z.string().max(300),
        state: z.string().max(40),
        size: z.number(),
      }),
    )
    .max(1000),
});
export type Release = z.infer<typeof ReleaseSchema>;

/** `gh api --paginate --slurp` gives pages of releases; a plain list is read too. */
const ReleasesSchema = z.union([
  z.array(ReleaseSchema).max(10_000),
  z.array(z.array(ReleaseSchema).max(1000)).max(100),
]);

export function readReleases(value: unknown): Release[] {
  const parsed = ReleasesSchema.parse(value);
  return parsed.flat() as Release[];
}

/** The version a release tag names (`v1.2.0` → `1.2.0`), or null for any other tag. */
export function tagVersion(tag: string): string | null {
  if (!tag.startsWith("v")) return null;
  const version = tag.slice(1);
  return RELEASE_VERSION.test(version) ? version : null;
}

/** Which channel a published release belongs to; null for one no feed may name. */
export function releaseChannel(release: Release): UpdateChannel | null {
  if (release.draft || release.published_at === null) return null;
  const version = tagVersion(release.tag_name);
  if (version === null) return null;
  return isPrerelease(version) || release.prerelease ? "beta" : "stable";
}

/** True when the release's zip for `arch` is uploaded (not just started) and not empty. */
export function hasZip(release: Release, version: string, arch: UpdateArch): boolean {
  const name = artifactFileName(version, arch, "zip");
  return release.assets.some(
    (asset) => asset.name === name && asset.state === "uploaded" && asset.size > 0,
  );
}

/** A release's update file for `arch`: the zip's address, built from the version alone. */
export function releaseUpdate(
  version: string,
  arch: UpdateArch,
  publishedAt: string,
): ReleaseUpdate {
  if (!RELEASE_VERSION.test(version)) throw new Error(`Not a release version: ${version}`);
  return ReleaseUpdateSchema.parse({
    url: `${RELEASE_DOWNLOADS_URL}/v${version}/${artifactFileName(version, arch, "zip")}`,
    name: `${PRODUCT_NAME} ${version}`,
    notes: "",
    pub_date: publishedAt,
  });
}

export interface FeedOutput {
  feeds: ChannelFeed[];
  /** One per release and architecture a feed names. */
  updates: { tag: string; arch: UpdateArch; update: ReleaseUpdate }[];
}

/** The newest release each channel offers each architecture, and their update files. */
export function buildFeeds(releases: readonly Release[]): FeedOutput {
  const feeds: ChannelFeed[] = [];
  const updates = new Map<string, FeedOutput["updates"][number]>();
  for (const arch of ARCHES) {
    for (const channel of CHANNELS) {
      let best: { release: Release; version: string } | null = null;
      for (const release of releases) {
        const releaseChannelName = releaseChannel(release);
        if (releaseChannelName === null) continue;
        // Stable sees only stable releases; beta sees both.
        if (channel === "stable" && releaseChannelName !== "stable") continue;
        const version = tagVersion(release.tag_name) as string;
        if (!hasZip(release, version, arch)) continue;
        if (best === null || compareVersions(version, best.version) > 0)
          best = { release, version };
      }
      if (best === null) continue;
      const publishedAt = best.release.published_at as string;
      feeds.push(
        ChannelFeedSchema.parse({
          schema: CHANNEL_FEED_SCHEMA,
          channel,
          arch,
          version: best.version,
          tag: best.release.tag_name,
          publishedAt,
        }),
      );
      const key = `${best.release.tag_name}/${arch}`;
      if (!updates.has(key)) {
        updates.set(key, {
          tag: best.release.tag_name,
          arch,
          update: releaseUpdate(best.version, arch, publishedAt),
        });
      }
    }
  }
  return { feeds, updates: [...updates.values()] };
}

/**
 * Checks that the release a `published` event named is in the list, published, with both zips:
 * the workflow fails loudly rather than leave the feeds behind without saying why.
 */
export function checkPublished(releases: readonly Release[], tag: string): string[] {
  const version = tagVersion(tag);
  if (version === null) return [`${tag} is not a release tag (v and a version).`];
  const release = releases.find((candidate) => candidate.tag_name === tag);
  if (release === undefined) return [`The release ${tag} is not in the list of releases.`];
  if (release.draft) return [`The release ${tag} is a draft: feeds never name a draft.`];
  if (release.published_at === null) return [`The release ${tag} has no publication date.`];
  return ARCHES.filter((arch) => !hasZip(release, version, arch)).map(
    (arch) =>
      `The release ${tag} has no ${artifactFileName(version, arch, "zip")}: its ${arch} feed stays on the previous release.`,
  );
}

/** The files `buildFeeds` describes, as paths under the output folder and their contents. */
export function feedFiles(output: FeedOutput): { file: string; contents: string }[] {
  return [
    ...output.updates.map(({ tag, arch, update }) => ({
      file: path.join("releases", tag, releaseUpdateName(arch)),
      contents: `${JSON.stringify(update, null, 2)}\n`,
    })),
    ...output.feeds.map((feed) => ({
      file: path.join("feeds", channelFeedName(feed.channel, feed.arch)),
      contents: `${JSON.stringify(feed, null, 2)}\n`,
    })),
  ];
}

const MAX_RELEASES_BYTES = 64 * 1024 * 1024;

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      releases: { type: "string" },
      out: { type: "string" },
      expect: { type: "string" },
    },
    strict: true,
  });
  if (values.releases === undefined || values.out === undefined) {
    console.error(
      "usage: node packaging/update-feed.ts --releases releases.json --out dir [--expect vX.Y.Z]",
    );
    return 2;
  }
  if ((await stat(values.releases)).size > MAX_RELEASES_BYTES) {
    console.error(`${values.releases} is too large to be a list of releases.`);
    return 1;
  }
  const releases = readReleases(JSON.parse(await readFile(values.releases, "utf8")));
  if (values.expect !== undefined) {
    const problems = checkPublished(releases, values.expect);
    for (const problem of problems) console.error(`::warning::${problem}`);
    // A draft or a missing release means the list is not what the event said: stop.
    if (problems.some((problem) => !problem.includes(` has no ${ARTIFACT_NAME}-`))) return 1;
  }
  const output = buildFeeds(releases);
  for (const { file, contents } of feedFiles(output)) {
    const target = path.join(values.out, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
    console.log(`[update-feed] ${file}`);
  }
  for (const feed of output.feeds) {
    console.log(`[update-feed] ${feed.channel} ${feed.arch}: ${feed.version}`);
  }
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
