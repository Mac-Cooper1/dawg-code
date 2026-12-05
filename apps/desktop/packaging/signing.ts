/**
 * Signing and notarization, for the release workflow (.github/workflows/release.yml). Off unless
 * `package.ts --sign` asks for it: every other build, CI's included, stays unsigned exactly as
 * electron-builder.config.ts says (`identity: null`, no notarization).
 *
 * The credentials are electron-builder's documented environment variables, which the workflow
 * fills from repository secrets of the same names:
 * - signing: CSC_LINK (the Developer ID Application certificate, a base64 .p12) and
 *   CSC_KEY_PASSWORD;
 * - notarization, one of: APPLE_API_KEY (the App Store Connect key, a .p8 file's path),
 *   APPLE_API_KEY_ID and APPLE_API_ISSUER; or APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and
 *   APPLE_TEAM_ID.
 *
 * A signed build is notarized too: a Developer ID signature without notarization still meets
 * Gatekeeper's warning, so `--sign` refuses to run with only half the credentials. When both
 * notarization sets are there, the API key's is used and the Apple ID's is taken out of the
 * environment first (`unusedNotaryVariables`), so electron-builder sees one set only.
 *
 * The app inside the disk image is signed, notarized and stapled; the disk image itself is left
 * unsigned. electron-builder 26 notarizes only the app, and a signed but unnotarized disk image
 * would meet Gatekeeper's warning when it is opened, which an unsigned one does not.
 */
import type { Configuration } from "electron-builder";

export const SIGNING_VARIABLES = ["CSC_LINK", "CSC_KEY_PASSWORD"] as const;
export const NOTARY_API_KEY_VARIABLES = [
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
] as const;
export const NOTARY_APPLE_ID_VARIABLES = [
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
] as const;

type Env = Readonly<Record<string, string | undefined>>;

function present(env: Env, names: readonly string[]): boolean {
  return names.every((name) => (env[name] ?? "") !== "");
}

/** Which notarization credentials are set: the API key, an Apple ID, or none. */
export function notaryCredentials(env: Env): "api-key" | "apple-id" | null {
  if (present(env, NOTARY_API_KEY_VARIABLES)) return "api-key";
  if (present(env, NOTARY_APPLE_ID_VARIABLES)) return "apple-id";
  return null;
}

/** The variables of the notarization set not used, to take out before electron-builder runs. */
export function unusedNotaryVariables(env: Env): string[] {
  const unused =
    notaryCredentials(env) === "api-key" ? NOTARY_APPLE_ID_VARIABLES : NOTARY_API_KEY_VARIABLES;
  return unused.filter((name) => env[name] !== undefined);
}

/** What is missing for a signed and notarized build; empty when it can be made. */
export function missingSigningVariables(env: Env): string[] {
  const missing: string[] = SIGNING_VARIABLES.filter((name) => (env[name] ?? "") === "");
  if (notaryCredentials(env) === null) {
    missing.push(
      `${NOTARY_API_KEY_VARIABLES.join(", ")} (or ${NOTARY_APPLE_ID_VARIABLES.join(", ")})`,
    );
  }
  return missing;
}

/**
 * The packaging config with signing and notarization on: the identity comes from CSC_LINK, the
 * hardened runtime and entitlements stay as the config sets them, and the disk image stays
 * unsigned (see above). Everything else is unchanged.
 */
export function signedConfig(config: Configuration): Configuration {
  const { identity: _unsigned, ...mac } = config.mac ?? {};
  return {
    ...config,
    mac: { ...mac, notarize: true },
    dmg: { ...config.dmg, sign: false },
  };
}
