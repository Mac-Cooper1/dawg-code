/**
 * Auto-update (Phase 5, Part A, "Auto-update"): the state main shares with windows, and the feed
 * addresses and format that main, the release workflow's feed builder (packaging/update-feed.ts)
 * and the docs agree on.
 *
 * How an update is found. Squirrel.Mac's own static-JSON mode compares the feed's version with
 * the running one as a numeric string, which puts "1.3.0-beta.2" above "1.3.0": it would never
 * move a beta user to the release of the same version, and could move someone backwards. So dawg
 * decides itself, with semantic version ordering:
 *
 * 1. Main fetches the channel's feed for this Mac's architecture, a small JSON file of dawg's own
 *    (`ChannelFeed`), kept as an asset of the fixed-tag release `update-feeds`.
 * 2. When the version it names is newer than the running one (and a stable Mac is never offered
 *    a prerelease), main hands Electron's `autoUpdater` that release's own update file,
 *    `update-<arch>.json` in Squirrel's default format, at an address main builds from the
 *    checked version and architecture. No address is ever taken from a feed.
 * 3. Squirrel downloads the zip it names, checks its code signature against the running app's,
 *    and installs it when the app quits.
 *
 * The requests carry nothing but these addresses (the channel, the architecture, the version
 * chosen): no identifiers and no headers of dawg's own.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------------------------
// Channels and the state windows show
// ---------------------------------------------------------------------------------------------

/** Settings → General → Updates. Beta sees stable releases too; stable never sees a beta. */
export const UpdateChannelSchema = z.enum(["stable", "beta"]);
export type UpdateChannel = z.infer<typeof UpdateChannelSchema>;

/** The two builds dawg-code ships. */
export const UpdateArchSchema = z.enum(["arm64", "x64"]);
export type UpdateArch = z.infer<typeof UpdateArchSchema>;

/**
 * Why this copy never checks for updates:
 * - development: run from a checkout, not packaged;
 * - unsigned: packaged without a Developer ID signature, which Squirrel.Mac needs to check an
 *   update against;
 * - test: started by an end-to-end test;
 * - not-in-applications: not in an Applications folder, so it cannot replace itself;
 * - platform: not macOS.
 */
export const UpdateUnsupportedSchema = z.enum([
  "development",
  "unsigned",
  "test",
  "not-in-applications",
  "platform",
]);
export type UpdateUnsupported = z.infer<typeof UpdateUnsupportedSchema>;

export const UpdateStatusSchema = z.enum([
  /** Nothing checked yet in this run (the first check comes a little after launch). */
  "idle",
  "checking",
  "up-to-date",
  /** A newer version was found and Squirrel is downloading it. */
  "downloading",
  /** Downloaded: it installs when dawg-code quits, or now with Restart to update. */
  "ready",
  /** The last check failed; `error` says why. The next daily check tries again. */
  "failed",
]);
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

export const UpdateStateSchema = z.object({
  /** The running app's version. */
  currentVersion: z.string(),
  channel: UpdateChannelSchema,
  /** Null when this copy checks for updates; otherwise why it never does. */
  unsupported: UpdateUnsupportedSchema.nullable(),
  status: UpdateStatusSchema,
  /** The newer version being downloaded or ready to install; null otherwise. */
  availableVersion: z.string().nullable(),
  /** When the last check finished (ms since the epoch); null before the first. */
  checkedAt: z.number().nullable(),
  /** Why the last check failed, as a sentence; null otherwise. */
  error: z.string().nullable(),
});
export type UpdateState = z.infer<typeof UpdateStateSchema>;

// ---------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------

/**
 * A release version: semantic versioning's `MAJOR.MINOR.PATCH` with an optional prerelease
 * (`1.2.0-beta.1`), no build metadata, no leading zeros. Anything else is not a release.
 */
export const RELEASE_VERSION =
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-((?:0|[1-9]\d{0,8}|\d*[A-Za-z-][0-9A-Za-z-]{0,31})(?:\.(?:0|[1-9]\d{0,8}|\d*[A-Za-z-][0-9A-Za-z-]{0,31})){0,7}))?$/;

export const ReleaseVersionSchema = z.string().max(128).regex(RELEASE_VERSION);

// ---------------------------------------------------------------------------------------------
// Feeds
// ---------------------------------------------------------------------------------------------

/** The fixed tag of the release whose assets are the channel feeds. */
export const UPDATE_FEEDS_TAG = "update-feeds";

/**
 * Where a release's assets download from (GitHub redirects to its storage): `PROJECT_URL`'s
 * releases. Spelled out rather than imported because bridge.ts imports this file (its settings
 * hold the channel); updates.test.ts checks the two agree.
 */
export const RELEASE_DOWNLOADS_URL = "https://github.com/Mac-Cooper1/dawg-code/releases/download";

/** `stable-arm64.json`: one feed per channel and architecture. */
export function channelFeedName(channel: UpdateChannel, arch: UpdateArch): string {
  return `${channel}-${arch}.json`;
}

/** The fixed address of a channel's feed. */
export function channelFeedUrl(channel: UpdateChannel, arch: UpdateArch): string {
  return `${RELEASE_DOWNLOADS_URL}/${UPDATE_FEEDS_TAG}/${channelFeedName(channel, arch)}`;
}

/** `update-arm64.json`: a release's own update file, in Squirrel.Mac's default format. */
export function releaseUpdateName(arch: UpdateArch): string {
  return `update-${arch}.json`;
}

/** A release's update file, from a version already checked against `RELEASE_VERSION`. */
export function releaseUpdateUrl(version: string, arch: UpdateArch): string {
  if (!RELEASE_VERSION.test(version)) throw new Error(`Not a release version: ${version}`);
  return `${RELEASE_DOWNLOADS_URL}/v${version}/${releaseUpdateName(arch)}`;
}

/** The current format of a channel feed. A newer `schema` is not read. */
export const CHANNEL_FEED_SCHEMA = 1;

/**
 * A channel feed: the newest published release a channel offers an architecture. Written by the
 * `update-feeds` workflow only for published releases, never for a draft.
 */
export const ChannelFeedSchema = z.strictObject({
  schema: z.literal(CHANNEL_FEED_SCHEMA),
  channel: UpdateChannelSchema,
  arch: UpdateArchSchema,
  version: ReleaseVersionSchema,
  /** The release's tag: `v` and the version. */
  tag: z.string().max(130),
  /** When the release was published (ISO 8601). */
  publishedAt: z.string().max(64),
});
export type ChannelFeed = z.infer<typeof ChannelFeedSchema>;

/**
 * A release's `update-<arch>.json`, as Squirrel.Mac's default server type reads it: the zip to
 * download and what to call it. Only `url` is required by Squirrel.
 */
export const ReleaseUpdateSchema = z.strictObject({
  url: z.url(),
  name: z.string(),
  notes: z.string(),
  pub_date: z.string(),
});
export type ReleaseUpdate = z.infer<typeof ReleaseUpdateSchema>;
