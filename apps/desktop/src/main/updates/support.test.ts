/** Only a signed, packaged copy in Applications that no test started may check for updates. */
import { describe, expect, it, vi } from "vitest";
import {
  bundleOf,
  type CodesignResult,
  hasDeveloperIdSignature,
  type SupportInput,
  teamIdentifier,
  updateSupport,
} from "./support.ts";

const BUNDLE = "/Applications/dawg-code.app";

const DEVELOPER_ID = [
  "Executable=/Applications/dawg-code.app/Contents/MacOS/dawg-code",
  "Identifier=io.github.mac-cooper1.dawg-code",
  "Authority=Developer ID Application: Example Person (AB12CD34EF)",
  "Authority=Developer ID Certification Authority",
  "Authority=Apple Root CA",
  "TeamIdentifier=AB12CD34EF",
].join("\n");

const AD_HOC = [
  "Executable=/Users/you/Downloads/dawg-code.app/Contents/MacOS/dawg-code",
  "Signature=adhoc",
  "TeamIdentifier=not set",
].join("\n");

function codesign(display: string, verify = 0) {
  return vi.fn(async (args: string[]): Promise<CodesignResult> => {
    if (args[0] === "--verify") return { code: verify, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: display };
  });
}

function input(overrides: Partial<SupportInput> = {}): SupportInput {
  return {
    platform: "darwin",
    isPackaged: true,
    env: {},
    hasSwitch: () => false,
    inApplicationsFolder: () => true,
    bundlePath: BUNDLE,
    codesign: codesign(DEVELOPER_ID),
    ...overrides,
  };
}

describe("updateSupport", () => {
  it("allows a Developer ID-signed, packaged copy in Applications", async () => {
    const run = codesign(DEVELOPER_ID);
    expect(await updateSupport(input({ codesign: run }))).toBeNull();
    // argv lists with the bundle's path as one argument, never a shell string.
    expect(run.mock.calls.map(([args]) => args)).toEqual([
      ["--verify", "--strict", BUNDLE],
      ["--display", "--verbose=2", BUNDLE],
    ]);
  });

  it("refuses a checkout without running codesign", async () => {
    const run = codesign(DEVELOPER_ID);
    expect(await updateSupport(input({ isPackaged: false, codesign: run }))).toBe("development");
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a copy a test started: Playwright's switches or the tests' variables", async () => {
    const run = codesign(DEVELOPER_ID);
    expect(
      await updateSupport(
        input({ hasSwitch: (name) => name === "remote-debugging-port", codesign: run }),
      ),
    ).toBe("test");
    expect(
      await updateSupport(input({ env: { DAWG_TEST_SERVER_URL: "http://127.0.0.1:1" } })),
    ).toBe("test");
    expect(await updateSupport(input({ env: { DAWG_ENGINE: "mock" } }))).toBe("test");
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses an unsigned, ad-hoc or failing signature", async () => {
    expect(await updateSupport(input({ codesign: codesign(AD_HOC) }))).toBe("unsigned");
    expect(await updateSupport(input({ codesign: codesign(DEVELOPER_ID, 1) }))).toBe("unsigned");
    // Signed by a team, but not with a Developer ID (an Apple Development certificate).
    const development = DEVELOPER_ID.replace("Developer ID Application", "Apple Development");
    expect(await updateSupport(input({ codesign: codesign(development) }))).toBe("unsigned");
  });

  it("refuses a copy outside Applications, and anything but macOS", async () => {
    expect(await updateSupport(input({ inApplicationsFolder: () => false }))).toBe(
      "not-in-applications",
    );
    expect(await updateSupport(input({ platform: "linux" }))).toBe("platform");
  });
});

describe("signatures", () => {
  it("reads the team only when one is set", () => {
    expect(teamIdentifier(DEVELOPER_ID)).toBe("AB12CD34EF");
    expect(teamIdentifier(AD_HOC)).toBeNull();
    expect(teamIdentifier("TeamIdentifier=lowercase1")).toBeNull();
    expect(teamIdentifier("")).toBeNull();
  });

  it("checks only an absolute .app path", async () => {
    const run = codesign(DEVELOPER_ID);
    expect(await hasDeveloperIdSignature("dawg-code.app", run)).toBe(false);
    expect(await hasDeveloperIdSignature("/Applications/dawg-code", run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("finds the bundle from the executable", () => {
    expect(bundleOf("/Applications/dawg-code.app/Contents/MacOS/dawg-code")).toBe(BUNDLE);
  });
});
