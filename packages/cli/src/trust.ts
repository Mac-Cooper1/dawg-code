/**
 * Consent for the code a project supplies, on the command line (Phase 4 spec, principle 3).
 *
 * - Interactive `dawg` asks once per project, before the first prompt, when hooks, skills or MCP
 *   servers wait for consent. Yes is kept (the app and later runs see it); no keeps them off for
 *   this run, and the next run asks again.
 * - `dawg -p` never runs unapproved code. `--approve-project-code` approves what the project
 *   defines now, before the session opens, and says so on standard error; it is for scripts in
 *   a project the person controls.
 *
 * Phase 6, milestone 20: in a chat with a dawg the folder is the dawg's home. It is named as
 * "Rex’s folder", its code runs in Rex's sandbox, and what a dawg never uses of it is said, in the
 * words the app's dialog has (@dawg/protocol's dawg-folder-code.ts).
 */
import { realpath } from "node:fs/promises";
import { DawgStore, type Engine, isDawgFolder } from "@dawg/engine";
import {
  type Client,
  type CodeApproval,
  DAWG_FOLDER_CODE,
  dawgFolderNotes,
  dawgFolderText,
  type EventPayload,
  visibleLine,
} from "@dawg/protocol";

/** The dawg a session is a chat with, as the engine has it; null for a session of a project. */
export interface ChatDawg {
  name: string;
  handle: string;
}
export function dawgOf(engine: Engine, sessionId: string): ChatDawg | null {
  const record = engine.get(sessionId)?.dawg?.record;
  return record === undefined
    ? null
    : { name: visibleLine(record.name, 80), handle: record.handle };
}

/** The dawg whose own folder this is, or holds it; null for any other. For `dawg compat`. */
export async function dawgOfFolder(dataRoot: string, folder: string): Promise<ChatDawg | null> {
  // By the folder itself, never by how its path is spelled.
  if (!isDawgFolder(dataRoot, folder)) return null;
  const real = await realpath(folder).catch(() => folder);
  const id = /\/dawgs\/(d-[0-9a-z]{8})\/home(?:\/|$)/i.exec(real)?.[1]?.toLowerCase();
  if (id === undefined) return null;
  const found = await new DawgStore({ dataRoot }).find(id).catch(() => null);
  if (found === null || found.kind === "unreadable") return null;
  const { name, handle } = found.dawg.record;
  return { name: visibleLine(name, 80), handle };
}

/** What waits for consent, as lines for the terminal. */
export function approvalLines(
  approval: CodeApproval,
  projectDir: string,
  dawg: ChatDawg | null = null,
): string[] {
  const waiting = approval.items.filter((item) => item.status === "needs-approval");
  const folder = dawg === null ? null : DAWG_FOLDER_CODE.folder(dawg.name);
  const lines =
    folder === null
      ? [`${projectDir} has code that runs on your Mac and waits for your approval:`]
      : [dawgFolderText(folder, waiting, true)];
  for (const item of waiting) {
    // Round 6: a language server's name says what it is ("Language server: gopls").
    const kind =
      item.kind === "mcp-server" ? "MCP server: " : item.kind === "other" ? "" : `${item.kind}: `;
    lines.push(`  ${kind}${item.name}`);
    lines.push(`    from ${item.source.path}`);
    const notes = folder === null ? item.notes : dawgFolderNotes(folder, item);
    for (const note of notes) lines.push(`    ${note}`);
  }
  return lines;
}

export type ProjectCodeAnswer = "approved" | "declined" | "nothing";

/**
 * Asks once whether the project's waiting code may run. `ask` shows the question and returns the
 * next line of input (null at its end).
 */
export async function askProjectCode(
  client: Client,
  projectDir: string,
  io: { line(text: string): void; ask(question: string): Promise<string | null> },
  dawg: ChatDawg | null = null,
): Promise<ProjectCodeAnswer> {
  const report = await client.request("project.inspect", { projectDir });
  const approval = report.approval;
  if (approval === null || approval.approved) return "nothing";
  for (const line of approvalLines(approval, projectDir, dawg)) io.line(line);
  const answer = await io.ask("Let them run? y = yes, n = not now: ");
  if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
    io.line(
      dawg === null
        ? "They stay off for this run; dawg asks again next time."
        : DAWG_FOLDER_CODE.stayOff,
    );
    return "declined";
  }
  await client.request("project.trust", { projectDir, hash: approval.hash, approved: true });
  io.line(dawg === null ? "Approved. dawg asks again if they change." : DAWG_FOLDER_CODE.approved);
  return "approved";
}

/** `--approve-project-code`: approves what the project defines now. */
export async function approveProjectCode(
  client: Client,
  projectDir: string,
  log: (line: string) => void,
  dawg: ChatDawg | null = null,
): Promise<void> {
  const report = await client.request("project.inspect", { projectDir });
  const approval = report.approval;
  if (approval === null || approval.approved) return;
  const waiting = approval.items.filter((item) => item.status === "needs-approval");
  await client.request("project.trust", { projectDir, hash: approval.hash, approved: true });
  const names = waiting.map((item) => item.name).join("; ");
  if (dawg !== null) {
    const folder = DAWG_FOLDER_CODE.folder(dawg.name);
    log(DAWG_FOLDER_CODE.approvedByFlag(waiting.length, folder, names));
    return;
  }
  log(
    `Approved ${waiting.length} ${waiting.length === 1 ? "item" : "items"} of project code (--approve-project-code): ${names}`,
  );
}

/** One line for a hook that ran, as the transcript shows it. */
export function hookLine(payload: EventPayload<"hook.ran">): string {
  const { hook } = payload;
  const said = payload.message === null ? "" : `: ${payload.message}`;
  switch (payload.outcome) {
    case "blocked":
      return `(${hook.event} hook blocked${said})`;
    case "timeout":
      return `(${hook.event} hook timed out: ${hook.command})`;
    case "error":
      return `(${hook.event} hook failed${payload.exitCode === null ? "" : ` with exit code ${payload.exitCode}`}${said})`;
    case "success":
      return payload.decision === null
        ? `(${hook.event} hook ran: ${hook.command})`
        : `(${hook.event} hook said ${payload.decision}${said})`;
  }
}

/** The quiet notice for hooks held back for consent. */
export function skippedLine(
  payload: EventPayload<"hook.skipped">,
  headless: boolean,
  dawg: ChatDawg | null = null,
): string {
  const files = payload.sources.map((source) => source.path).join(", ");
  if (dawg !== null) {
    return `Hooks in ${files} were not run: they wait for your approval. ${DAWG_FOLDER_CODE.where(dawg.name, dawg.handle)}`;
  }
  return headless
    ? `Hooks in ${files} were not run: they wait for your approval. Run dawg in the project to review them, or pass --approve-project-code.`
    : `Hooks in ${files} were not run: they wait for your approval. Start dawg again in the project to review them.`;
}
