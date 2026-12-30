/**
 * The names a release's files carry on GitHub, and the addresses people download them from.
 *
 * electron-builder names every file with the version (`artifactFileName` in update-feed.ts).
 * The release workflow's `draft` job keeps that name for the two `.zip` files, which the update
 * feeds look up by it, and drops the version from the two `.dmg` files, which are what a person
 * downloads. A disk image then has the same name in every release, so one address fetches the
 * newest release's whatever its version: GitHub answers
 * `<project>/releases/latest/download/<name>` with that file from the latest release, which is
 * never a draft, a prerelease or the `update-feeds` release.
 *
 * The README's download buttons and its Install table use those addresses.
 * release-files.test.ts runs the workflow's steps and reads the README, so the three agree.
 */
import { ARTIFACT_NAME } from "../electron-builder.config.ts";
import { RELEASES_URL } from "../src/shared/bridge.ts";
import { RELEASE_DOWNLOADS_URL, type UpdateArch } from "../src/shared/updates.ts";

/** The file that lists every release file's SHA-256. */
export const CHECKSUMS_FILE_NAME = "SHA256SUMS.txt";

/** A release's disk image for one architecture: `dawg-code-arm64.dmg`, in every release. */
export function downloadFileName(arch: UpdateArch): string {
  return `${ARTIFACT_NAME}-${arch}.dmg`;
}

/** Where the newest stable release's disk image downloads from, whatever its version. */
export function latestDownloadUrl(arch: UpdateArch): string {
  return `${RELEASES_URL}/latest/download/${downloadFileName(arch)}`;
}

/** Where one release's own disk image downloads from: what that release's notes link to. */
export function releaseDownloadUrl(tag: string, arch: UpdateArch): string {
  return `${RELEASE_DOWNLOADS_URL}/${tag}/${downloadFileName(arch)}`;
}
