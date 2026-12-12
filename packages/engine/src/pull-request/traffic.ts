/**
 * Round 9: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` stops the pull request and merge request
 * lookups, as Claude Code documents it (code.claude.com/docs/en/env-vars): "any non-empty value"
 * turns the traffic off, and `0` or `false` still do, unlike most switches. Only unsetting it lets
 * the lookups run again.
 *
 * It is read where the person may set it: the engine's own environment, and the `env` of every
 * settings file, file by file rather than as `env` merges them. A kill switch, as
 * CLAUDE_CODE_DISABLE_CRON is (compat's schedule/switches.ts): one level that sets it keeps it on,
 * so a project's file that sets it to "" cannot turn back on what the person turned off. A project
 * that sets it only stops lookups, which needs no consent.
 *
 * Read at each lookup, so a change to a settings file applies from the next one.
 */
import { readSettingsObjects, type SettingsFolders } from "@dawg/compat";

export const NONESSENTIAL_TRAFFIC_ENV = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";

/**
 * Whether an environment (or a settings file's `env`) sets the switch: to anything but nothing.
 * A number or true written in a file without quotes counts too; the safe side is off.
 */
export function trafficOffIn(env: Readonly<Record<string, unknown>> | null | undefined): boolean {
  const value = env?.[NONESSENTIAL_TRAFFIC_ENV];
  return value !== undefined && value !== null && value !== "";
}

/** Whether any settings file that applies sets the switch in its `env`. Never throws. */
export async function trafficOffInSettings(folders: SettingsFolders): Promise<boolean> {
  try {
    for (const file of await readSettingsObjects(folders)) {
      const env = file.data?.env;
      if (typeof env === "object" && env !== null && !Array.isArray(env)) {
        if (trafficOffIn(env as Record<string, unknown>)) return true;
      }
    }
  } catch {
    // Unreadable settings say nothing about the switch.
  }
  return false;
}
