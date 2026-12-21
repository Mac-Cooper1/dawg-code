/**
 * What starts a job that starts on an event (Phase 6, milestone 18), on its card and in Jobs: its
 * icon, and the event written out in full: the folder's whole path, the whole command, or the
 * repository with its host and the pull request's number.
 */
import { type DawgTrigger, visibleText } from "@dawg/protocol";
import type { IconName } from "../ui/index.ts";
import { JOB_WORDS } from "./job-words.ts";

/** A job's icon: a clock for one by time, else what it watches. */
export function jobIcon(event: DawgTrigger | undefined): IconName {
  switch (event?.kind) {
    case "folder":
      return "folder";
    case "command":
      return "terminal";
    case "pull-request":
      return "branch";
    default:
      return "clock";
  }
}

/** The event in full, as text that can be read whole and copied. */
export function eventInFull(event: DawgTrigger): string {
  switch (event.kind) {
    case "folder":
      return visibleText(event.path);
    case "command":
      return visibleText(event.command);
    case "pull-request":
      return visibleText(
        `${event.host}/${event.owner}/${event.name}\n${JOB_WORDS.pullRequest(event.number)}`,
      );
  }
}

/** What the block that holds it is called. */
export function eventLabel(event: DawgTrigger): string {
  return JOB_WORDS.eventIs[event.kind];
}
