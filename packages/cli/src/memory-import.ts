/**
 * `/memory import` at the terminal (interactive mode, round 4): shows what importing Claude Code's
 * auto memory for the project would copy (`memory.importPreview`: file names, sizes, what happens
 * to each, the index lines), asks yes or no, and copies exactly that (`memory.import`). A `-p`
 * run gets the engine's own command instead, which shows the same and a code to confirm with.
 */
import { memoryImportDone, memoryImportLines, showPath } from "@dawg/engine";
import type { Client, SessionSummary } from "@dawg/protocol";

export async function importMemoryInteractively(
  client: Client,
  session: Pick<SessionSummary, "cwd" | "projectDir">,
  io: {
    line(text: string): void;
    /** Writes a question and reads the answer; null at the end of input. */
    ask(question: string): Promise<string | null>;
    homeDir: string;
  },
): Promise<void> {
  const plan = await client.request("memory.importPreview", { projectDir: session.projectDir });
  for (const line of memoryImportLines(plan, (file) => showPath(file, session.cwd, io.homeDir))) {
    io.line(line);
  }
  if (plan.hash === null) return;
  const answer = (await io.ask("Import this into dawg's memory? [y/N] "))?.trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") {
    io.line("Nothing was imported.");
    return;
  }
  const result = await client.request("memory.import", {
    projectDir: session.projectDir,
    hash: plan.hash,
  });
  io.line(memoryImportDone(result));
}
