/**
 * Added (Phase 5, round 6): language servers in the report and the approval list. The engine
 * names each "Language server: <name>" (an item of kind "other") and, in the report, says its
 * state, so Settings → Project setup and the trust dialog can call it what it is.
 */
import type { CompatItem, LanguageServerState } from "@dawg/protocol";
import type { TagTone } from "../ui/index.ts";

const SERVER_NAME = /^Language server: (.+)$/;

/** Whether a report or approval item is a language server. */
export function isLanguageServer(item: Pick<CompatItem, "kind" | "name" | "languageServer">) {
  return (
    item.languageServer !== undefined || (item.kind === "other" && SERVER_NAME.test(item.name))
  );
}

/** A language server's state, as its tag reads, with the tag's colour. */
export const LANGUAGE_SERVER_STATE: Record<LanguageServerState, { label: string; tone: TagTone }> =
  {
    running: { label: "Running", tone: "green" },
    ready: { label: "Starts when needed", tone: "neutral" },
    starting: { label: "Starting", tone: "neutral" },
    "needs-approval": { label: "Needs approval", tone: "amber" },
    "not-installed": { label: "Not installed", tone: "neutral" },
    failed: { label: "Failed", tone: "red" },
  };
