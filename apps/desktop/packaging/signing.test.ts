/** Signing stays off unless asked for, and asks for every credential it needs. */
import { describe, expect, it } from "vitest";
import config from "../electron-builder.config.ts";
import {
  missingSigningVariables,
  notaryCredentials,
  signedConfig,
  unusedNotaryVariables,
} from "./signing.ts";

const CERTIFICATE = { CSC_LINK: "MIIK…base64", CSC_KEY_PASSWORD: "p" };
const API_KEY = { APPLE_API_KEY: "/tmp/key.p8", APPLE_API_KEY_ID: "ABC", APPLE_API_ISSUER: "uuid" };
const APPLE_ID = {
  APPLE_ID: "dev@example.com",
  APPLE_APP_SPECIFIC_PASSWORD: "abcd-efgh",
  APPLE_TEAM_ID: "TEAM123",
};

describe("signing", () => {
  it("is off in the packaging config itself", () => {
    expect(config.mac?.identity).toBeNull();
    expect(config.mac?.notarize).toBe(false);
    expect(config.dmg?.sign).toBe(false);
  });

  it("names what is missing for a signed and notarized build", () => {
    expect(missingSigningVariables({})).toEqual([
      "CSC_LINK",
      "CSC_KEY_PASSWORD",
      "APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER (or APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID)",
    ]);
    expect(missingSigningVariables({ ...CERTIFICATE, CSC_KEY_PASSWORD: "" })).toEqual([
      "CSC_KEY_PASSWORD",
      expect.stringContaining("APPLE_API_KEY"),
    ]);
    expect(missingSigningVariables({ ...CERTIFICATE, ...API_KEY })).toEqual([]);
    expect(missingSigningVariables({ ...CERTIFICATE, ...APPLE_ID })).toEqual([]);
    // Half of one set is no set.
    expect(missingSigningVariables({ ...CERTIFICATE, APPLE_ID: "dev@example.com" })).toHaveLength(
      1,
    );
  });

  it("prefers the API key when both notarization sets are there", () => {
    expect(notaryCredentials({ ...API_KEY, ...APPLE_ID })).toBe("api-key");
    expect(notaryCredentials(APPLE_ID)).toBe("apple-id");
    expect(notaryCredentials({})).toBeNull();
  });

  it("names the other notarization set's variables, so only one set reaches electron-builder", () => {
    expect(unusedNotaryVariables({ ...CERTIFICATE, ...API_KEY, ...APPLE_ID }).sort()).toEqual([
      "APPLE_APP_SPECIFIC_PASSWORD",
      "APPLE_ID",
      "APPLE_TEAM_ID",
    ]);
    // A stray half of the API key set goes when the Apple ID's is the one used.
    expect(unusedNotaryVariables({ ...APPLE_ID, APPLE_API_KEY_ID: "ABC" })).toEqual([
      "APPLE_API_KEY_ID",
    ]);
    expect(unusedNotaryVariables(API_KEY)).toEqual([]);
  });

  it("turns on signing and notarization, keeping the hardened runtime and entitlements", () => {
    const signed = signedConfig(config);
    expect(signed.mac && "identity" in signed.mac).toBe(false);
    expect(signed.mac).toMatchObject({
      notarize: true,
      hardenedRuntime: true,
      entitlements: "packaging/entitlements.mac.plist",
      entitlementsInherit: "packaging/entitlements.mac.plist",
      minimumSystemVersion: "14.0",
    });
    // electron-builder notarizes only the app: the disk image is left unsigned.
    expect(signed.dmg?.sign).toBe(false);
    expect(signed.publish).toBeNull();
    // The config it came from is unchanged.
    expect(config.mac?.identity).toBeNull();
  });
});
