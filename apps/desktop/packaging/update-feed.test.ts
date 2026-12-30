/** The update feeds the `update-feeds` workflow writes from the repository's releases. */

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import config from "../electron-builder.config.ts";
import { ChannelFeedSchema, ReleaseUpdateSchema } from "../src/shared/updates.ts";
import {
  artifactFileName,
  buildFeeds,
  checkPublished,
  feedFiles,
  type Release,
  readReleases,
  releaseChannel,
  tagVersion,
} from "./update-feed.ts";

function release(
  tag: string,
  options: {
    draft?: boolean;
    prerelease?: boolean;
    arches?: string[];
    published?: string | null;
  } = {},
): Release {
  const version = tag.slice(1);
  return {
    tag_name: tag,
    draft: options.draft ?? false,
    prerelease: options.prerelease ?? false,
    published_at: options.published === undefined ? "2026-12-01T10:00:00Z" : options.published,
    assets: (options.arches ?? ["arm64", "x64"]).flatMap((arch) => [
      { name: `dawg-code-${version}-${arch}.zip`, state: "uploaded", size: 1000 },
      // A release's disk image carries no version (release-files.ts).
      { name: `dawg-code-${arch}.dmg`, state: "uploaded", size: 1000 },
    ]),
  };
}

function feed(output: ReturnType<typeof buildFeeds>, channel: string, arch: string) {
  return output.feeds.find((candidate) => candidate.channel === channel && candidate.arch === arch);
}

describe("artifact names", () => {
  it("match electron-builder's artifactName and product name", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder's macro syntax.
    expect(config.mac?.artifactName).toBe("dawg-code-${version}-${arch}.${ext}");
    expect(config.productName).toBe("Dawg Code");
    expect(artifactFileName("1.2.0", "arm64", "zip")).toBe("dawg-code-1.2.0-arm64.zip");
    expect(artifactFileName("1.3.0-beta.1", "x64", "dmg")).toBe("dawg-code-1.3.0-beta.1-x64.dmg");
  });
});

describe("tags and channels", () => {
  it("reads only v and a release version", () => {
    expect(tagVersion("v1.2.0")).toBe("1.2.0");
    expect(tagVersion("v1.2.0-beta.1")).toBe("1.2.0-beta.1");
    for (const tag of ["update-feeds", "1.2.0", "v1.2", "v01.2.0", "v1.2.0+build", "v1.2.0;rm"]) {
      expect(tagVersion(tag), tag).toBeNull();
    }
  });

  it("puts a prerelease suffix or GitHub's prerelease mark on beta, and drafts nowhere", () => {
    expect(releaseChannel(release("v1.2.0"))).toBe("stable");
    expect(releaseChannel(release("v1.3.0-beta.1"))).toBe("beta");
    expect(releaseChannel(release("v1.3.0", { prerelease: true }))).toBe("beta");
    expect(releaseChannel(release("v1.4.0", { draft: true }))).toBeNull();
    expect(releaseChannel(release("v1.4.0", { published: null }))).toBeNull();
    expect(releaseChannel(release("update-feeds"))).toBeNull();
  });
});

describe("buildFeeds", () => {
  it("gives stable the newest release and beta the newest of either", () => {
    const output = buildFeeds([
      release("v1.1.0"),
      release("v1.2.0"),
      release("v1.3.0-beta.2"),
      release("v1.3.0-beta.10"),
      release("v1.0.0"),
    ]);
    expect(feed(output, "stable", "arm64")?.version).toBe("1.2.0");
    expect(feed(output, "stable", "x64")?.version).toBe("1.2.0");
    // beta.10 comes after beta.2, numerically.
    expect(feed(output, "beta", "arm64")?.version).toBe("1.3.0-beta.10");
    for (const each of output.feeds) expect(ChannelFeedSchema.parse(each)).toEqual(each);
  });

  it("moves beta on to the release of the same version", () => {
    const output = buildFeeds([release("v1.3.0-beta.2"), release("v1.3.0")]);
    expect(feed(output, "beta", "arm64")?.version).toBe("1.3.0");
    expect(feed(output, "stable", "arm64")?.version).toBe("1.3.0");
  });

  it("never names a draft, and never a prerelease on stable", () => {
    const output = buildFeeds([
      release("v1.2.0"),
      release("v2.0.0", { draft: true }),
      release("v1.5.0", { prerelease: true }),
      release("v1.6.0-rc.1"),
    ]);
    expect(feed(output, "stable", "arm64")?.version).toBe("1.2.0");
    expect(feed(output, "beta", "arm64")?.version).toBe("1.6.0-rc.1");
    expect(output.feeds.map((each) => each.version)).not.toContain("2.0.0");
  });

  it("skips a release whose zip for an architecture is missing or not finished", () => {
    const partial = release("v1.3.0", { arches: ["arm64"] });
    const broken = release("v1.4.0");
    broken.assets = broken.assets.map((asset) =>
      asset.name.endsWith("arm64.zip") ? { ...asset, state: "starter" } : asset,
    );
    const output = buildFeeds([release("v1.2.0"), partial, broken]);
    expect(feed(output, "stable", "arm64")?.version).toBe("1.3.0");
    expect(feed(output, "stable", "x64")?.version).toBe("1.4.0");
  });

  it("writes no feed for a channel with nothing published", () => {
    const output = buildFeeds([release("v1.0.0-beta.1")]);
    expect(feed(output, "stable", "arm64")).toBeUndefined();
    expect(feed(output, "beta", "arm64")?.version).toBe("1.0.0-beta.1");
  });

  it("makes each named release's update file point at its own zip", () => {
    const output = buildFeeds([release("v1.2.0"), release("v1.3.0-beta.1")]);
    const update = output.updates.find(
      (each) => each.tag === "v1.3.0-beta.1" && each.arch === "x64",
    );
    expect(update?.update).toEqual({
      url: "https://github.com/Mac-Cooper1/dawg-code/releases/download/v1.3.0-beta.1/dawg-code-1.3.0-beta.1-x64.zip",
      name: "Dawg Code 1.3.0-beta.1",
      notes: "",
      pub_date: "2026-12-01T10:00:00Z",
    });
    expect(ReleaseUpdateSchema.parse(update?.update)).toBeTruthy();
    // One file per release and architecture, however many feeds name it.
    expect(output.updates).toHaveLength(4);
  });

  it("lists every release file before any channel feed", () => {
    const files = feedFiles(buildFeeds([release("v1.2.0")])).map((each) => each.file);
    expect(files).toEqual([
      path.join("releases", "v1.2.0", "update-arm64.json"),
      path.join("releases", "v1.2.0", "update-x64.json"),
      path.join("feeds", "stable-arm64.json"),
      path.join("feeds", "beta-arm64.json"),
      path.join("feeds", "stable-x64.json"),
      path.join("feeds", "beta-x64.json"),
    ]);
  });
});

describe("checkPublished", () => {
  it("accepts a published release with both zips", () => {
    expect(checkPublished([release("v1.2.0")], "v1.2.0")).toEqual([]);
  });

  it("names a draft, a missing release, a non-release tag and a missing zip", () => {
    expect(checkPublished([release("v1.2.0", { draft: true })], "v1.2.0")[0]).toMatch(/draft/);
    expect(checkPublished([], "v1.2.0")[0]).toMatch(/not in the list/);
    expect(checkPublished([], "update-feeds")[0]).toMatch(/not a release tag/);
    expect(checkPublished([release("v1.2.0", { arches: ["arm64"] })], "v1.2.0")).toEqual([
      "The release v1.2.0 has no dawg-code-1.2.0-x64.zip: its x64 feed stays on the previous release.",
    ]);
  });
});

describe("readReleases", () => {
  it("reads a plain list and gh's pages", () => {
    expect(readReleases([release("v1.0.0")])).toHaveLength(1);
    expect(readReleases([[release("v1.0.0")], [release("v1.1.0")]])).toHaveLength(2);
    expect(() => readReleases({ tag_name: "v1.0.0" })).toThrow();
  });
});

describe("the command", () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir !== null) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it("writes the feeds and release files, and refuses an event's draft", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "dawg-feeds-"));
    const list = path.join(dir, "releases.json");
    await writeFile(list, JSON.stringify([[release("v1.2.0"), release("v1.3.0-beta.1")]]));
    const out = path.join(dir, "out");
    const script = path.join(import.meta.dirname, "update-feed.ts");
    const ok = spawnSync(
      process.execPath,
      [script, "--releases", list, "--out", out, "--expect", "v1.3.0-beta.1"],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(ok.status, ok.stderr).toBe(0);
    const beta = JSON.parse(await readFile(path.join(out, "feeds", "beta-arm64.json"), "utf8"));
    expect(beta).toEqual({
      schema: 1,
      channel: "beta",
      arch: "arm64",
      version: "1.3.0-beta.1",
      tag: "v1.3.0-beta.1",
      publishedAt: "2026-12-01T10:00:00Z",
    });
    const update = JSON.parse(
      await readFile(path.join(out, "releases", "v1.2.0", "update-x64.json"), "utf8"),
    );
    expect(update.url).toMatch(/\/v1\.2\.0\/dawg-code-1\.2\.0-x64\.zip$/);

    await writeFile(list, JSON.stringify([release("v1.4.0", { draft: true })]));
    const draft = spawnSync(
      process.execPath,
      [script, "--releases", list, "--out", path.join(dir, "out2"), "--expect", "v1.4.0"],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(draft.status).toBe(1);
    expect(draft.stderr).toMatch(/draft/);
  });
});

// Round 6 review: for a release event GitHub checks out the release's tag, so an old release's
// event would rebuild every feed with the rules that release shipped with.
describe("the update-feeds workflow", () => {
  const workflow = path.resolve(import.meta.dirname, "../../../.github/workflows/update-feeds.yml");

  it("builds the feeds with the default branch's feed builder, whatever release started it", async () => {
    const text = await readFile(workflow, "utf8");
    const build = text.slice(text.indexOf("\n  build:\n"), text.indexOf("\n  publish:\n"));
    expect(build).not.toBe("");
    const checkout = build.slice(build.indexOf("actions/checkout@"));
    const step = checkout.slice(0, checkout.indexOf("\n      - "));
    expect(step).toMatch(/\n {10}ref: \$\{\{ github\.event\.repository\.default_branch \}\}\n/);
    expect(step).toMatch(/\n {10}persist-credentials: false/);
    // The writing job checks nothing out at all.
    const publish = text.slice(text.indexOf("\n  publish:\n"));
    expect(publish).not.toContain("actions/checkout");
  });
});
