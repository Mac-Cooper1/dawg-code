/**
 * Language servers in `project.inspect`: the compatibility report lists the servers a project's
 * languages call for (@dawg/compat's lsp/report.ts); the engine adds what only it knows. One
 * waiting for consent says so (its item was marked by ../trust/report.ts), and one with a process
 * says whether it is starting, running, or failed and why.
 */
import type { CompatItem } from "@dawg/protocol";
import type { ServerStatus } from "./manager.ts";

export function withLanguageServers(
  items: readonly CompatItem[],
  states: ReadonlyMap<string, ServerStatus>,
): CompatItem[] {
  return items.map((item) => {
    const server = item.languageServer;
    if (server === undefined || server.state === "not-installed") return item;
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
            `It failed and is not started again until the project's sessions are reopened.${live.failure === null ? "" : ` ${live.failure}`}`,
            ...item.notes,
          ]
        : item.notes;
    return { ...item, notes, languageServer: { ...server, state: live.state } };
  });
}
