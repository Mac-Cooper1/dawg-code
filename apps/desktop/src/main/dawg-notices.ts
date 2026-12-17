/**
 * Phase 6, milestone 13: the engine host's word about the dawgs (shared/engine-host-messages.ts),
 * to the notification service: a notification for a run that finished, failed or needs the
 * person, and the count of dawgs that need them for the Dock badge. Checked against the schema
 * as every message from the engine host is; anything else is not this file's.
 */
import type { SavedDawgs } from "../shared/bridge.ts";
import { HostToMainSchema } from "../shared/engine-host-messages.ts";
import type { NotificationService } from "./notifications.ts";

/**
 * Where a new window opens for a notification clicked with none: the dawg, at the run when there
 * is one. Merge with group chats: never a group chat's page the window last showed, which would
 * otherwise come back in its place.
 */
export function dawgsForNotice(
  saved: SavedDawgs | undefined,
  dawgId: string,
  runId: string | null,
): SavedDawgs {
  const { runId: _shown, ...kept } = saved ?? { chatOwners: {} };
  return {
    ...kept,
    shown: true,
    dawgId,
    page: runId === null ? "chat" : "activity",
    chatId: null,
    groupId: null,
    ...(runId === null ? {} : { runId }),
  };
}

export function tellOfDawgs(
  service: Pick<NotificationService<unknown>, "showDawg" | "setDawgCount">,
  raw: unknown,
): void {
  const parsed = HostToMainSchema.safeParse(raw);
  if (!parsed.success) return;
  const message = parsed.data;
  if (message.type === "dawg-notice") {
    const { type: _type, ...notice } = message;
    void service.showDawg(notice).catch(() => false);
  } else if (message.type === "dawg-attention") {
    service.setDawgCount(message.count);
  }
}
