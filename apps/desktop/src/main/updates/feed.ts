/**
 * Reading a channel feed (shared/updates.ts, `ChannelFeed`): one small JSON file, fetched with
 * nothing but its address, read with a size and time limit, and checked before anything in it is
 * believed. Only the version is used from it; every address main hands Squirrel is built from that
 * checked version and the running app's architecture.
 */
import {
  type ChannelFeed,
  ChannelFeedSchema,
  type UpdateArch,
  type UpdateChannel,
} from "../../shared/updates.ts";
import { isPrerelease } from "./version.ts";

/** A feed is a few hundred bytes; anything much larger is not one. */
export const FEED_MAX_BYTES = 16 * 1024;
export const FEED_TIMEOUT_MS = 30_000;

/** The part of `fetch` the feed reader uses, so tests (and main's own session) can stand in. */
export type FeedFetch = (
  url: string,
  init: {
    method: "GET";
    credentials: "omit";
    cache: "no-store";
    redirect: "follow";
    signal: AbortSignal;
  },
) => Promise<Response>;

/** Why a feed could not be used, as a sentence for Settings → General's one line. */
export class FeedError extends Error {}

/**
 * Checks a feed's contents against the channel and architecture asked for. A stable feed never
 * names a prerelease, and the tag must be the version's own, so a feed cannot point anywhere else.
 */
export function readChannelFeed(
  value: unknown,
  channel: UpdateChannel,
  arch: UpdateArch,
): ChannelFeed {
  const parsed = ChannelFeedSchema.safeParse(value);
  if (!parsed.success) throw new FeedError("The update feed could not be read.");
  const feed = parsed.data;
  if (feed.channel !== channel || feed.arch !== arch || feed.tag !== `v${feed.version}`) {
    throw new FeedError("The update feed did not match this channel.");
  }
  if (channel === "stable" && isPrerelease(feed.version)) {
    throw new FeedError("The update feed did not match this channel.");
  }
  return feed;
}

/** Reads at most `limit` bytes of a response body; more than that is an error, not a truncation. */
async function readLimited(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new FeedError("The update feed was too large to be one.");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Fetches and checks the feed at `url`. The request sends no cookies or credentials, skips every
 * cache, adds no headers and follows GitHub's redirect to its storage.
 */
export async function fetchChannelFeed(
  fetchImpl: FeedFetch,
  url: string,
  channel: UpdateChannel,
  arch: UpdateArch,
  timeoutMs = FEED_TIMEOUT_MS,
): Promise<ChannelFeed> {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
      signal,
    });
  } catch {
    throw new FeedError("Could not reach the update server.");
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new FeedError("No release has been published on this channel yet.");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new FeedError(`The update server answered with status ${response.status}.`);
  }
  let text: string;
  try {
    text = await readLimited(response, FEED_MAX_BYTES);
  } catch (error) {
    if (error instanceof FeedError) throw error;
    throw new FeedError("Could not reach the update server.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FeedError("The update feed could not be read.");
  }
  return readChannelFeed(value, channel, arch);
}
