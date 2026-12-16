/**
 * The protocol's methods about a dawg's workspace (Phase 6, milestone 17), for the host
 * (../host/host.ts): `dawg.workspace`, and `dawg.clone.make`, `.branch`, `.diff` and `.bring`
 * (./workspace.ts). Making a copy and bringing a branch in are the person's acts: no tool calls
 * them, only a client.
 */
import type { Handlers } from "@dawg/protocol";
import type { DawgWorkspace } from "./workspace.ts";

export function workspaceHandlers(
  workspace: DawgWorkspace,
): Pick<
  Handlers,
  | "dawg.workspace"
  | "dawg.clone.make"
  | "dawg.clone.branch"
  | "dawg.clone.diff"
  | "dawg.clone.bring"
> {
  return {
    "dawg.workspace": async ({ dawgId }) => workspace.view(dawgId),
    "dawg.clone.make": async ({ dawgId, source }) => ({
      clone: await workspace.make(dawgId, source),
    }),
    "dawg.clone.branch": async ({ dawgId, clone, branch }) =>
      workspace.branch(dawgId, clone, branch),
    "dawg.clone.diff": async ({ dawgId, clone, branch, path }) =>
      workspace.diff(dawgId, clone, branch, path),
    "dawg.clone.bring": async ({ dawgId, clone, branch, commit, as }) => ({
      brought: await workspace.bring(dawgId, clone, { branch, commit, as }),
    }),
  };
}
