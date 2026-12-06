/**
 * The report's items for preview servers: one per entry of a project's launch files, saying what
 * it runs or opens and what dawg ignores. Consent is the engine's to add: an entry with a command
 * waits for the person's approval before the Preview pane may start it.
 */
import type { CompatItem } from "@dawg/protocol";
import { displayPath } from "../report/files.ts";
import type { ReportContext } from "../report/types.ts";
import { describeLaunchCommand, describeLaunchEnv, readLaunchSetup } from "./load.ts";
import type { LaunchConfiguration } from "./parse.ts";

/** The report's name for an entry, which consent matches on. */
export function launchItemName(config: Pick<LaunchConfiguration, "name">): string {
  return `Preview server: ${config.name}`;
}

/** The report's name for a launch file that cannot be used as a whole. */
export const LAUNCH_FILE_ITEM_NAME = "Preview servers";

export const AUTO_VERIFY_NOTE =
  "autoVerify is read but does nothing: dawg's agent has no preview tools yet.";

/** What an entry does, as its first note: "Runs npm run dev in apps/web, then opens …". */
export function launchSummary(config: LaunchConfiguration): string {
  if (config.command === null)
    return `Opens ${config.url} in the Preview pane without starting anything.`;
  const where = config.cwdLabel === "" ? "" : ` in ${config.cwdLabel}`;
  return `Runs ${describeLaunchCommand(config)}${where}${launchEnvText(config)} from the Preview pane, then opens ${config.url}.`;
}

/** ", with NODE_ENV=development set", or "" for an entry without variables. */
export function launchEnvText(config: Pick<LaunchConfiguration, "env">): string {
  const env = describeLaunchEnv(config);
  return env.length === 0 ? "" : `, with ${env.join(" ")} set`;
}

export async function launchReportItems(context: ReportContext): Promise<CompatItem[]> {
  if (context.projectDir === null) return [];
  const setup = await readLaunchSetup(context.projectDir);
  const items: CompatItem[] = [];
  for (const file of setup.files) {
    const fileNotes = [...file.notes];
    if (file.autoVerify !== null) fileNotes.push(AUTO_VERIFY_NOTE);
    if (file.error !== null) {
      items.push({
        kind: "other",
        name: LAUNCH_FILE_ITEM_NAME,
        source: file.source,
        status: "invalid",
        notes: [file.error, ...fileNotes],
      });
      continue;
    }
    if (file.configurations.length === 0 && fileNotes.length > 0) {
      items.push({
        kind: "other",
        name: LAUNCH_FILE_ITEM_NAME,
        source: file.source,
        status: "partly-supported",
        notes: fileNotes,
      });
    }
    file.configurations.forEach((config, index) => {
      const notes =
        config.status === "invalid" ? [...config.notes] : [launchSummary(config), ...config.notes];
      if (setup.replaced.includes(config)) {
        const own = setup.files.find((other) => other.source.origin === "dawg");
        notes.push(
          `Not used: ${own ? displayPath(own.source.path, context) : ".dawg/launch.json"} has its own entry named "${config.name}".`,
        );
      }
      // The file's own notes go with its first entry, so none is lost.
      if (index === 0) notes.push(...fileNotes);
      const status =
        config.status === "loaded" && index === 0 && fileNotes.length > 0
          ? "partly-supported"
          : config.status;
      items.push({
        kind: "other",
        name: launchItemName(config),
        source: config.source,
        status,
        notes,
      });
    });
  }
  return items;
}
