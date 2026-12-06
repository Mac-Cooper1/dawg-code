/** The feed addresses main, the feed builder and the docs agree on. */
import { describe, expect, it } from "vitest";
import { PROJECT_URL } from "./bridge.ts";
import {
  channelFeedUrl,
  RELEASE_DOWNLOADS_URL,
  ReleaseVersionSchema,
  releaseUpdateUrl,
} from "./updates.ts";

describe("update addresses", () => {
  it("are the project's release downloads", () => {
    expect(RELEASE_DOWNLOADS_URL).toBe(`${PROJECT_URL}/releases/download`);
    expect(channelFeedUrl("stable", "x64")).toBe(
      `${PROJECT_URL}/releases/download/update-feeds/stable-x64.json`,
    );
    expect(releaseUpdateUrl("1.3.0-beta.1", "arm64")).toBe(
      `${PROJECT_URL}/releases/download/v1.3.0-beta.1/update-arm64.json`,
    );
  });

  it("are built only from a release version", () => {
    for (const version of ["../update-feeds", "1.2.0/../../x", "1.2.0?x=1", "1.2.0#x", ""]) {
      expect(() => releaseUpdateUrl(version, "arm64"), version).toThrow(/Not a release version/);
      expect(ReleaseVersionSchema.safeParse(version).success, version).toBe(false);
    }
  });
});
