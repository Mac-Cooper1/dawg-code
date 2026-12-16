/**
 * The protocol's methods about group chats, for the host (../host/host.ts; Phase 6, milestone 7).
 * `dawg.group.open` opens one on the connection as `session.resume` opens a session; from then on
 * the host sends the session methods a group chat has to it (`routedToGroup`).
 */
import type { ClientCapabilities, Handlers, SessionSnapshot } from "@dawg/protocol";
import type { GroupChat } from "./group-chat.ts";
import type { DawgGroups } from "./groups.ts";

type GroupHandlers = Pick<
  Handlers,
  | "dawg.group.list"
  | "dawg.group.create"
  | "dawg.group.update"
  | "dawg.group.delete"
  | "dawg.group.open"
  | "dawg.group.continue"
>;

export function groupHandlers(
  groups: DawgGroups,
  connection: {
    holder: symbol;
    capabilities(): Partial<ClientCapabilities>;
    /** The group chat is open on the connection from now on: its events come here. */
    attach(chat: GroupChat): SessionSnapshot;
  },
): GroupHandlers {
  return {
    "dawg.group.list": () => groups.list(),
    "dawg.group.create": async (params) => ({ group: await groups.create(params) }),
    "dawg.group.update": async (params) => ({ group: await groups.update(params) }),
    "dawg.group.delete": async ({ groupId }) => {
      await groups.delete(groupId);
      return {};
    },
    "dawg.group.open": async ({ groupId }) =>
      connection.attach(await groups.open(groupId, connection.holder, connection.capabilities())),
    "dawg.group.continue": ({ groupId }) => groups.continue(groupId, connection.holder),
  };
}
