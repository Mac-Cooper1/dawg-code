/** Reading a channel feed: nothing but its address goes out, and nothing unchecked comes in. */
import { describe, expect, it, vi } from "vitest";
import { channelFeedUrl } from "../../shared/updates.ts";
import { FEED_MAX_BYTES, type FeedFetch, fetchChannelFeed, readChannelFeed } from "./feed.ts";

const FEED = {
  schema: 1,
  channel: "beta",
  arch: "arm64",
  version: "1.3.0-beta.1",
  tag: "v1.3.0-beta.1",
  publishedAt: "2026-12-01T10:00:00Z",
};

function answer(body: string, status = 200): FeedFetch {
  return vi.fn(async () => new Response(body, { status }));
}

describe("readChannelFeed", () => {
  it("accepts a feed for the channel and architecture asked for", () => {
    expect(readChannelFeed(FEED, "beta", "arm64").version).toBe("1.3.0-beta.1");
  });

  it("refuses another channel, architecture or tag, and a beta on stable", () => {
    expect(() => readChannelFeed(FEED, "beta", "x64")).toThrow(/did not match/);
    expect(() => readChannelFeed({ ...FEED, tag: "v9.9.9" }, "beta", "arm64")).toThrow(
      /did not match/,
    );
    expect(() => readChannelFeed({ ...FEED, channel: "stable" }, "stable", "arm64")).toThrow(
      /did not match/,
    );
    expect(() => readChannelFeed(FEED, "stable", "arm64")).toThrow(/did not match/);
  });

  it("refuses anything that is not a feed: extra fields, a newer format, a non-version", () => {
    expect(() =>
      readChannelFeed({ ...FEED, url: "https://elsewhere.example" }, "beta", "arm64"),
    ).toThrow(/could not be read/);
    expect(() => readChannelFeed({ ...FEED, schema: 2 }, "beta", "arm64")).toThrow(
      /could not be read/,
    );
    expect(() =>
      readChannelFeed({ ...FEED, version: "../../x", tag: "v../../x" }, "beta", "arm64"),
    ).toThrow(/could not be read/);
    expect(() => readChannelFeed(null, "beta", "arm64")).toThrow(/could not be read/);
  });
});

describe("fetchChannelFeed", () => {
  const url = channelFeedUrl("beta", "arm64");

  it("asks with no credentials, no cache and no headers of its own", async () => {
    const fetchImpl = answer(JSON.stringify(FEED));
    const feed = await fetchChannelFeed(fetchImpl, url, "beta", "arm64");
    expect(feed.version).toBe("1.3.0-beta.1");
    expect(url).toBe(
      "https://github.com/Mac-Cooper1/dawg-code/releases/download/update-feeds/beta-arm64.json",
    );
    const [calledUrl, init] = vi.mocked(fetchImpl).mock.calls[0] ?? [];
    expect(calledUrl).toBe(url);
    expect(init).toMatchObject({
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
    });
    expect(Object.keys(init ?? {}).sort()).toEqual([
      "cache",
      "credentials",
      "method",
      "redirect",
      "signal",
    ]);
  });

  it("says what went wrong in a sentence", async () => {
    await expect(fetchChannelFeed(answer("", 404), url, "beta", "arm64")).rejects.toThrow(
      "No release has been published on this channel yet.",
    );
    await expect(fetchChannelFeed(answer("", 503), url, "beta", "arm64")).rejects.toThrow(
      "The update server answered with status 503.",
    );
    await expect(fetchChannelFeed(answer("{not json"), url, "beta", "arm64")).rejects.toThrow(
      "The update feed could not be read.",
    );
    const offline: FeedFetch = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(fetchChannelFeed(offline, url, "beta", "arm64")).rejects.toThrow(
      "Could not reach the update server.",
    );
  });

  it("stops reading a body larger than a feed could be", async () => {
    const huge = answer(`"${"x".repeat(FEED_MAX_BYTES + 10)}"`);
    await expect(fetchChannelFeed(huge, url, "beta", "arm64")).rejects.toThrow(/too large/);
  });

  it("gives up on a server that never answers", async () => {
    const hanging: FeedFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    await expect(fetchChannelFeed(hanging, url, "beta", "arm64", 20)).rejects.toThrow(
      "Could not reach the update server.",
    );
  });
});
