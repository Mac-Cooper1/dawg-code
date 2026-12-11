/**
 * Language servers in `project.inspect`: the compatibility report lists the servers a project's
 * languages call for (@dawg/compat's lsp/report.ts); the engine adds what only it knows. One
 * waiting for consent says so (its item was marked by ../trust/report.ts), and one with a process
 * says whether it is starting, running, or failed and why.
 *
 * Round 9: a failed server's note says it can be restarted, and a server that does not handle
 * some of its file types, because another claims them first (./claims.ts), says which and who.
 */
import { extensionList } from "@dawg/compat";
import type { CompatItem } from "@dawg/protocol";
import type { ExtensionOwner } from "./claims.ts";
import type { ServerStatus } from "./manager.ts";

/** Round 9: "Not used for .ts and .tsx files: my-plugin-ts handles them, being first." */
export function notUsedNotes(owners: readonly ExtensionOwner[]): string[] {
  return owners.map(
    ({ extensions, owner }) =>
      `Not used for ${extensionList(extensions)} files: ${owner} handles them, since the first server set up for a file type handles it.`,
  );
}

export function withLanguageServers(
  items: readonly CompatItem[],
  states: ReadonlyMap<string, ServerStatus>,
  notUsed: ReadonlyMap<string, readonly ExtensionOwner[]> = new Map(),
): CompatItem[] {
  return items.map((reported) => {
    const server = reported.languageServer;
    if (server === undefined || server.state === "not-installed") return reported;
    const owners = notUsed.get(server.server);
    const item =
      owners === undefined
        ? reported
        : { ...reported, notes: [...reported.notes, ...notUsedNotes(owners)] };
    if (item.status === "needs-approval") {
      // The approval note (trust/report.ts) already says what it runs; the report's own note
      // saying the same is left out.
      const first = item.notes[0] ?? "";
      const notes = item.notes.filter(
        (note, index) => index === 0 || !first.startsWith(note.replace(/\.$/, "")),
      );
      return { ...item, notes, languageServer: { ...server, state: "needs-approval" } };
    }
    const live = states.get(server.server);
    if (live === undefined) return item;
    const notes =
      live.state === "failed"
        ? [
            `It failed. Restart starts it again; so does reopening the project's sessions.${live.failure === null ? "" : ` ${live.failure}`}`,
            ...item.notes,
          ]
        : item.notes;
    return { ...item, notes, languageServer: { ...server, state: live.state } };
  });
}
