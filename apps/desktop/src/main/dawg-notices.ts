/**
 * Phase 6, milestone 13: the engine host's word about the dawgs (shared/engine-host-messages.ts),
 * to the notification service: a notification for a run that finished, failed or needs the
 * person, and the count of dawgs that need them for the Dock badge. Checked against the schema
 * as every message from the engine host is; anything else is not this file's.
 */
import { HostToMainSchema } from "../shared/engine-host-messages.ts";
import type { NotificationService } from "./notifications.ts";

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
