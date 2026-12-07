/**
 * The small hook-up Edit, Write and NotebookEdit share: after a change is written, ask the
 * session's language servers for the problems it brought (bounded; ../lsp/session-servers.ts) and
 * add them to the result, for the model as text and for the app on the diff. Nothing here can
 * fail the edit: the file is already written, so any trouble leaves the result as it was.
 */
import type { ContentPart } from "@dawg/protocol";
import type { ToolContext, ToolOutput } from "../contracts/tools.ts";
import { diagnosticsText } from "./diagnostics.ts";

export async function withDiagnostics(
  ctx: ToolContext,
  change: { filePath: string; before: string | null; after: string },
  output: ToolOutput,
): Promise<ToolOutput> {
  const servers = ctx.lsp;
  if (servers === undefined || output.isError === true) return output;
  let found: Awaited<ReturnType<typeof servers.afterEdit>>;
  try {
    found = await servers.afterEdit({ ...change, signal: ctx.signal });
  } catch {
    return output;
  }
  if (found === null || found.total === 0) return output;
  const note = diagnosticsText(found);
  const content: ContentPart[] = [...output.content];
  const last = content.at(-1);
  if (last?.type === "text")
    content[content.length - 1] = { ...last, text: `${last.text}\n\n${note}` };
  else content.push({ type: "text", text: note });
  const display =
    output.display?.kind === "diff" ? { ...output.display, diagnostics: found } : output.display;
  return { ...output, content, ...(display === undefined ? {} : { display }) };
}
