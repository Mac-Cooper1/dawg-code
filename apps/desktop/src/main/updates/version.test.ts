/** Semantic version order for updates: prereleases before their release, numbers as numbers. */
import { describe, expect, it } from "vitest";
import { compareVersions, isNewer, isPrerelease, parseVersion } from "./version.ts";

describe("parseVersion", () => {
  it("reads release versions and nothing else", () => {
    expect(parseVersion("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseVersion("1.2.3-beta.10")?.prerelease).toEqual(["beta", 10]);
    for (const text of [
      "",
      "1.2",
      "v1.2.3",
      "01.2.3",
      "1.2.3+build.1",
      "1.2.3-",
      "1.2.3-beta..1",
      "1.2.3 ",
      "1.2.3-01",
    ]) {
      expect(parseVersion(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("compareVersions", () => {
  // Each comes before the next (semver.org, section 11's example, and more).
  const ordered = [
    "0.9.9",
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.0.1",
    "1.2.0",
    "1.10.0",
    "2.0.0",
  ];

  it("orders by precedence", () => {
    for (let i = 0; i < ordered.length - 1; i += 1) {
      const a = ordered[i] as string;
      const b = ordered[i + 1] as string;
      expect(compareVersions(a, b), `${a} < ${b}`).toBeLessThan(0);
      expect(compareVersions(b, a), `${b} > ${a}`).toBeGreaterThan(0);
    }
    expect(compareVersions("1.3.0", "1.3.0")).toBe(0);
  });

  it("puts a release after its own betas, which a numeric string comparison does not", () => {
    expect(compareVersions("1.3.0-beta.2", "1.3.0")).toBeLessThan(0);
    expect(isNewer("1.3.0", "1.3.0-beta.2")).toBe(true);
    expect(isNewer("1.3.0-beta.2", "1.3.0")).toBe(false);
  });

  it("throws for something that is not a version", () => {
    expect(() => compareVersions("1.0", "1.0.0")).toThrow(/Not a release version/);
  });
});

describe("isNewer and isPrerelease", () => {
  it("never offers the same or an older version, or a non-version", () => {
    expect(isNewer("1.2.0", "1.2.0")).toBe(false);
    expect(isNewer("1.1.9", "1.2.0")).toBe(false);
    expect(isNewer("1.2.1", "1.2.0")).toBe(true);
    expect(isNewer("9.9.9", "dev")).toBe(false);
    expect(isNewer("latest", "1.2.0")).toBe(false);
  });

  it("knows a beta", () => {
    expect(isPrerelease("1.2.0-beta.1")).toBe(true);
    expect(isPrerelease("1.2.0")).toBe(false);
    expect(isPrerelease("nonsense")).toBe(false);
  });
});
